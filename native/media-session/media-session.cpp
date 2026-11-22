// subtitly-media-session: reads what Windows says is playing (the system media session that media keys and the volume
// flyout use) and prints it as JSON lines on stdout. It never touches audio: it only reads the title, the playback
// state and the timeline the player itself publishes.
//
// Output (one JSON object per line, UTF-8):
//   {"ev":"hello","v":1,"os":"10.0.22631"}
//   {"ev":"state","cause":"timeline","recv":<unix ms>,"current":"<app id>","sessions":[{...}]}
//     each session: app, title, artist, album, status (playing|paused|stopped|changing|opened|closed), rate,
//     pos/start/end (ms), upd (unix ms when the player last set the position), seekable
//   {"ev":"windows","list":[{hwnd,pid,exe,title,x,y,w,h,mon:{x,y,w,h},dpi,aumid,fg,min,cloaked}]}
//   {"ev":"url","hwnd":123,"url":"..."}           (UI Automation: the address bar of that window, when it has one)
//   {"ev":"error","what":"..."}
// Commands on stdin, one per line: "windows" ("windows all": tool windows too), "url <hwnd>", "poll <ms>", "quit".
// The program also ends when stdin closes.
//
// Build: native/media-session/build.cmd (MSVC + Windows SDK, static CRT: no runtime to install).
// Needs Windows 10 1809 (build 17763) or later; on older systems it prints {"ev":"error","what":"unsupported"} and ends.

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <dwmapi.h>
#include <shellscalingapi.h>
#include <shellapi.h>
#include <shobjidl.h>
#include <propkey.h>
#include <propvarutil.h>
#include <uiautomation.h>
#include <appmodel.h>
#include <oleacc.h>

#include <winrt/base.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Foundation.Metadata.h>
#include <winrt/Windows.Media.Control.h>

#include <atomic>
#include <cstdio>
#include <iostream>
#include <map>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#pragma comment(lib, "windowsapp.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "dwmapi.lib")
#pragma comment(lib, "shcore.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "oleaut32.lib")
#pragma comment(lib, "propsys.lib")
#pragma comment(lib, "uiautomationcore.lib")
#pragma comment(lib, "oleacc.lib")
#pragma comment(lib, "kernel32.lib")

using namespace winrt;
using namespace winrt::Windows::Media::Control;
using winrt::Windows::Foundation::TimeSpan;

static std::mutex g_out;
static std::atomic<int> g_pollMs{250};
static std::atomic<bool> g_quit{false};
static bool g_includeTool = false;  // "windows all": tool windows too (tests that hide their browser windows)

static std::string utf8(const std::wstring& w) {
  if (w.empty()) return {};
  int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), nullptr, 0, nullptr, nullptr);
  std::string s(n, '\0');
  WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), s.data(), n, nullptr, nullptr);
  return s;
}

static std::string esc(const std::wstring& w) {
  std::string s = utf8(w), o;
  o.reserve(s.size() + 8);
  for (unsigned char c : s) {
    switch (c) {
      case '"': o += "\\\""; break;
      case '\\': o += "\\\\"; break;
      case '\n': o += "\\n"; break;
      case '\r': o += "\\r"; break;
      case '\t': o += "\\t"; break;
      default:
        if (c < 0x20) {
          char b[8];
          sprintf_s(b, "\\u%04x", c);
          o += b;
        } else {
          o += (char)c;
        }
    }
  }
  return o;
}

static void emit(const std::string& line) {
  std::lock_guard<std::mutex> lock(g_out);
  fwrite(line.data(), 1, line.size(), stdout);
  fputc('\n', stdout);
  fflush(stdout);
}

static long long nowUnixMs() {
  FILETIME ft;
  GetSystemTimePreciseAsFileTime(&ft);
  ULARGE_INTEGER u;
  u.LowPart = ft.dwLowDateTime;
  u.HighPart = ft.dwHighDateTime;
  return (long long)((u.QuadPart - 116444736000000000ULL) / 10000ULL);
}

// winrt::clock ticks are 100 ns since 1601-01-01, like FILETIME
static long long toUnixMs(winrt::clock::time_point t) {
  long long ticks = t.time_since_epoch().count();
  if (ticks <= 0) return 0;
  return (ticks - 116444736000000000LL) / 10000LL;
}

static long long ms(TimeSpan t) { return t.count() / 10000LL; }

static const char* statusName(GlobalSystemMediaTransportControlsSessionPlaybackStatus s) {
  switch (s) {
    case GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing: return "playing";
    case GlobalSystemMediaTransportControlsSessionPlaybackStatus::Paused: return "paused";
    case GlobalSystemMediaTransportControlsSessionPlaybackStatus::Stopped: return "stopped";
    case GlobalSystemMediaTransportControlsSessionPlaybackStatus::Changing: return "changing";
    case GlobalSystemMediaTransportControlsSessionPlaybackStatus::Opened: return "opened";
    default: return "closed";
  }
}

static std::string describe(GlobalSystemMediaTransportControlsSession const& s) {
  std::string o = "{\"app\":\"" + esc(std::wstring(s.SourceAppUserModelId())) + "\"";
  try {
    auto p = s.TryGetMediaPropertiesAsync().get();
    if (p) {
      o += ",\"title\":\"" + esc(std::wstring(p.Title())) + "\"";
      o += ",\"artist\":\"" + esc(std::wstring(p.Artist())) + "\"";
      o += ",\"album\":\"" + esc(std::wstring(p.AlbumTitle())) + "\"";
      o += ",\"subtitle\":\"" + esc(std::wstring(p.Subtitle())) + "\"";
    }
  } catch (...) {
    o += ",\"propsError\":true";
  }
  try {
    auto pi = s.GetPlaybackInfo();
    o += ",\"status\":\"" + std::string(statusName(pi.PlaybackStatus())) + "\"";
    auto rate = pi.PlaybackRate();
    if (rate) {
      char b[32];
      sprintf_s(b, "%.4f", rate.Value());
      o += ",\"rate\":" + std::string(b);
    } else {
      o += ",\"rate\":null";
    }
    auto ty = pi.PlaybackType();
    if (ty) o += ",\"type\":" + std::to_string((int)ty.Value());
  } catch (...) {
    o += ",\"infoError\":true";
  }
  try {
    auto tl = s.GetTimelineProperties();
    o += ",\"pos\":" + std::to_string(ms(tl.Position()));
    o += ",\"start\":" + std::to_string(ms(tl.StartTime()));
    o += ",\"end\":" + std::to_string(ms(tl.EndTime()));
    o += ",\"seekMax\":" + std::to_string(ms(tl.MaxSeekTime()));
    o += ",\"upd\":" + std::to_string(toUnixMs(tl.LastUpdatedTime()));
  } catch (...) {
    o += ",\"timelineError\":true";
  }
  o += "}";
  return o;
}

// ---------------------------------------------------------------- windows (for placing the overlay)

struct WinInfo {
  HWND hwnd;
  DWORD pid;
  std::wstring exe, title, aumid;
  RECT r;
  RECT mon;
  UINT dpi;
  bool min, cloaked;
};

static std::wstring exeOf(DWORD pid) {
  std::wstring name;
  HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!h) return name;
  wchar_t buf[MAX_PATH * 2];
  DWORD n = (DWORD)std::size(buf);
  if (QueryFullProcessImageNameW(h, 0, buf, &n)) {
    std::wstring full(buf, n);
    size_t slash = full.find_last_of(L"\\/");
    name = slash == std::wstring::npos ? full : full.substr(slash + 1);
  }
  // a packaged app (Store apps): its app id
  CloseHandle(h);
  return name;
}

static std::wstring aumidOf(HWND hwnd, DWORD pid) {
  std::wstring id;
  IPropertyStore* ps = nullptr;
  if (SUCCEEDED(SHGetPropertyStoreForWindow(hwnd, IID_PPV_ARGS(&ps))) && ps) {
    PROPVARIANT v;
    PropVariantInit(&v);
    if (SUCCEEDED(ps->GetValue(PKEY_AppUserModel_ID, &v)) && v.vt == VT_LPWSTR && v.pwszVal) id = v.pwszVal;
    PropVariantClear(&v);
    ps->Release();
  }
  if (id.empty()) {
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (h) {
      wchar_t buf[APPLICATION_USER_MODEL_ID_MAX_LENGTH];
      UINT32 n = (UINT32)std::size(buf);
      if (GetApplicationUserModelId(h, &n, buf) == ERROR_SUCCESS) id = buf;
      CloseHandle(h);
    }
  }
  return id;
}

static BOOL CALLBACK enumProc(HWND hwnd, LPARAM lp) {
  auto* list = reinterpret_cast<std::vector<WinInfo>*>(lp);
  if (!IsWindowVisible(hwnd)) return TRUE;
  if (GetWindow(hwnd, GW_OWNER) != nullptr) return TRUE;
  LONG ex = GetWindowLongW(hwnd, GWL_EXSTYLE);
  if ((ex & WS_EX_TOOLWINDOW) && !g_includeTool) return TRUE;
  wchar_t title[512];
  int tl = GetWindowTextW(hwnd, title, (int)std::size(title));
  if (tl <= 0) return TRUE;
  WinInfo w{};
  w.hwnd = hwnd;
  GetWindowThreadProcessId(hwnd, &w.pid);
  w.title.assign(title, tl);
  w.exe = exeOf(w.pid);
  // the visible frame (without the invisible resize borders), in physical pixels
  if (FAILED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &w.r, sizeof(w.r)))) GetWindowRect(hwnd, &w.r);
  HMONITOR m = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
  MONITORINFO mi{sizeof(mi)};
  GetMonitorInfoW(m, &mi);
  w.mon = mi.rcMonitor;
  UINT dx = 96, dy = 96;
  GetDpiForMonitor(m, MDT_EFFECTIVE_DPI, &dx, &dy);
  w.dpi = dx;
  w.min = IsIconic(hwnd) != FALSE;
  BOOL cloaked = FALSE;
  DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloaked, sizeof(cloaked));
  w.cloaked = cloaked != FALSE;
  w.aumid = aumidOf(hwnd, w.pid);
  list->push_back(std::move(w));
  return TRUE;
}

static void listWindows() {
  std::vector<WinInfo> list;
  EnumWindows(enumProc, reinterpret_cast<LPARAM>(&list));
  HWND fg = GetForegroundWindow();
  std::string o = "{\"ev\":\"windows\",\"recv\":" + std::to_string(nowUnixMs()) + ",\"list\":[";
  bool first = true;
  for (auto& w : list) {
    if (!first) o += ",";
    first = false;
    o += "{\"hwnd\":" + std::to_string((long long)(intptr_t)w.hwnd) + ",\"pid\":" + std::to_string(w.pid) + ",\"exe\":\"" + esc(w.exe) + "\",\"title\":\"" + esc(w.title) + "\",\"aumid\":\"" + esc(w.aumid) + "\"";
    o += ",\"x\":" + std::to_string(w.r.left) + ",\"y\":" + std::to_string(w.r.top) + ",\"w\":" + std::to_string(w.r.right - w.r.left) + ",\"h\":" + std::to_string(w.r.bottom - w.r.top);
    o += ",\"mon\":{\"x\":" + std::to_string(w.mon.left) + ",\"y\":" + std::to_string(w.mon.top) + ",\"w\":" + std::to_string(w.mon.right - w.mon.left) + ",\"h\":" + std::to_string(w.mon.bottom - w.mon.top) + "}";
    o += ",\"dpi\":" + std::to_string(w.dpi) + ",\"fg\":" + std::string(w.hwnd == fg ? "true" : "false") + ",\"min\":" + std::string(w.min ? "true" : "false") + ",\"cloaked\":" + std::string(w.cloaked ? "true" : "false") + "}";
  }
  o += "]}";
  emit(o);
}

// ---------------------------------------------------------------- the address bar (UI Automation)

static IUIAutomation* g_uia = nullptr;

static bool looksLikeUrl(const std::wstring& v) {
  if (v.empty() || v.size() > 4096) return false;
  if (v.find(L' ') != std::wstring::npos) return false;
  return v.find(L'.') != std::wstring::npos || v.find(L"localhost") != std::wstring::npos || v.find(L"://") != std::wstring::npos;
}

// depth-first over the browser's own controls; web page content is never entered. A browser whose own interface is a
// document (Firefox) shows it right under the window: that one document is walked, any deeper one is a web page.
static bool findUrl(IUIAutomationTreeWalker* walker, IUIAutomationElement* el, int depth, std::wstring& out, int& budget, bool inDoc = false) {
  if (!el || depth > 16 || --budget < 0) return false;
  CONTROLTYPEID type = 0;
  el->get_CurrentControlType(&type);
  if (type == UIA_DocumentControlTypeId) {
    if (inDoc || depth > 2) return false;
    inDoc = true;
  }
  // the address bar: an Edit (Chromium) or a ComboBox (Firefox: "urlbar-input") whose value looks like an address
  if (type == UIA_EditControlTypeId || type == UIA_ComboBoxControlTypeId) {
    IUIAutomationValuePattern* vp = nullptr;
    if (SUCCEEDED(el->GetCurrentPatternAs(UIA_ValuePatternId, IID_PPV_ARGS(&vp))) && vp) {
      BSTR b = nullptr;
      if (SUCCEEDED(vp->get_CurrentValue(&b)) && b) {
        std::wstring v(b, SysStringLen(b));
        SysFreeString(b);
        if (looksLikeUrl(v)) {
          out = v;
          vp->Release();
          return true;
        }
      }
      vp->Release();
    }
  }
  IUIAutomationElement* child = nullptr;
  walker->GetFirstChildElement(el, &child);
  while (child) {
    if (findUrl(walker, child, depth + 1, out, budget, inDoc)) {
      child->Release();
      return true;
    }
    IUIAutomationElement* next = nullptr;
    walker->GetNextSiblingElement(child, &next);
    child->Release();
    child = next;
  }
  return false;
}

static bool walkForUrl(HWND hwnd, std::wstring& url) {
  bool found = false;
  IUIAutomationElement* root = nullptr;
  if (SUCCEEDED(g_uia->ElementFromHandle(hwnd, &root)) && root) {
    IUIAutomationTreeWalker* walker = nullptr;
    g_uia->get_ControlViewWalker(&walker);
    int budget = 1500;
    if (walker) {
      found = findUrl(walker, root, 0, url, budget);
      walker->Release();
    }
    root->Release();
  }
  return found;
}

static void readUrl(HWND hwnd) {
  std::wstring url;
  if (!g_uia) CoCreateInstance(CLSID_CUIAutomation, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&g_uia));
  if (g_uia && IsWindow(hwnd)) {
    wchar_t cls[64] = {0};
    GetClassNameW(hwnd, cls, 63);
    const bool gecko = std::wstring(cls) == L"MozillaWindowClass";
    if (gecko) {
      // Firefox builds its accessibility tree only when a client asks for it (an MSAA request on the window), and then
      // fills it in a moment later: ask, then look a few times within about 2.5 s
      IAccessible* acc = nullptr;
      if (SUCCEEDED(AccessibleObjectFromWindow(hwnd, (DWORD)OBJID_CLIENT, IID_IAccessible, (void**)&acc)) && acc) acc->Release();
    }
    for (int tries = 0; tries < (gecko ? 8 : 1); tries++) {
      if (walkForUrl(hwnd, url)) break;
      if (gecko) Sleep(300);
    }
  }
  emit("{\"ev\":\"url\",\"hwnd\":" + std::to_string((long long)(intptr_t)hwnd) + ",\"url\":\"" + esc(url) + "\"}");
}

// ---------------------------------------------------------------- the media sessions

class Watcher {
 public:
  void start() {
    mgr_ = GlobalSystemMediaTransportControlsSessionManager::RequestAsync().get();
    mgr_.SessionsChanged([this](auto&&, auto&&) { resubscribe(); report("sessions"); });
    mgr_.CurrentSessionChanged([this](auto&&, auto&&) { report("current"); });
    resubscribe();
    report("start");
  }

  // every few hundred ms: report only when something changed (some players publish without raising events)
  void poll() { report("poll", true); }

 private:
  void resubscribe() {
    std::lock_guard<std::recursive_mutex> lock(m_);
    for (auto& [s, tokens] : subs_) {
      try {
        s.PlaybackInfoChanged(tokens[0]);
        s.TimelinePropertiesChanged(tokens[1]);
        s.MediaPropertiesChanged(tokens[2]);
      } catch (...) {
      }
    }
    subs_.clear();
    for (auto const& s : mgr_.GetSessions()) {
      std::vector<event_token> t(3);
      t[0] = s.PlaybackInfoChanged([this](auto&&, auto&&) { report("playback"); });
      t[1] = s.TimelinePropertiesChanged([this](auto&&, auto&&) { report("timeline"); });
      t[2] = s.MediaPropertiesChanged([this](auto&&, auto&&) { report("media"); });
      subs_.push_back({s, t});
    }
  }

  void report(const char* cause, bool onlyIfChanged = false) {
    std::lock_guard<std::recursive_mutex> lock(m_);
    std::string body;
    try {
      std::string current;
      auto cur = mgr_.GetCurrentSession();
      if (cur) current = esc(std::wstring(cur.SourceAppUserModelId()));
      body = "\"current\":\"" + current + "\",\"sessions\":[";
      bool first = true;
      for (auto const& s : mgr_.GetSessions()) {
        if (!first) body += ",";
        first = false;
        body += describe(s);
      }
      body += "]";
    } catch (hresult_error const& e) {
      emit("{\"ev\":\"error\",\"what\":\"" + esc(std::wstring(e.message())) + "\"}");
      failed();
      return;
    } catch (...) {
      failed();
      return;
    }
    errors_ = 0;
    if (onlyIfChanged && body == last_) return;
    last_ = body;
    emit("{\"ev\":\"state\",\"cause\":\"" + std::string(cause) + "\",\"recv\":" + std::to_string(nowUnixMs()) + "," + body + "}");
  }

  // the session service went away (Explorer restarted...): after a few failures in a row the program ends and the app
  // starts it again, which asks Windows for a fresh session manager
  void failed() {
    if (++errors_ >= 10) {
      emit("{\"ev\":\"error\",\"what\":\"session manager lost\"}");
      fflush(stdout);
      ExitProcess(4);
    }
  }

  int errors_ = 0;
  GlobalSystemMediaTransportControlsSessionManager mgr_{nullptr};
  std::vector<std::pair<GlobalSystemMediaTransportControlsSession, std::vector<event_token>>> subs_;
  std::recursive_mutex m_;
  std::string last_;
};

static std::wstring osVersion() {
  typedef LONG(WINAPI * RtlGetVersionFn)(PRTL_OSVERSIONINFOW);
  RTL_OSVERSIONINFOW v{sizeof(v)};
  auto fn = (RtlGetVersionFn)GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "RtlGetVersion");
  if (fn) fn(&v);
  return std::to_wstring(v.dwMajorVersion) + L"." + std::to_wstring(v.dwMinorVersion) + L"." + std::to_wstring(v.dwBuildNumber);
}

int wmain(int argc, wchar_t** argv) {
  // physical pixels everywhere (the app turns them into its own pixels per monitor)
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  for (int i = 1; i < argc; i++) {
    std::wstring a = argv[i];
    if (a == L"--poll" && i + 1 < argc) g_pollMs = _wtoi(argv[++i]);
  }
  winrt::init_apartment(winrt::apartment_type::multi_threaded);
  emit("{\"ev\":\"hello\",\"v\":1,\"os\":\"" + esc(osVersion()) + "\"}");

  // the session manager exists from Windows 10 1809 on
  if (!winrt::Windows::Foundation::Metadata::ApiInformation::IsTypePresent(L"Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager")) {
    emit("{\"ev\":\"error\",\"what\":\"unsupported\"}");
    return 2;
  }

  Watcher watcher;
  try {
    watcher.start();
  } catch (hresult_error const& e) {
    emit("{\"ev\":\"error\",\"what\":\"" + esc(std::wstring(e.message())) + "\"}");
    return 3;
  }

  std::thread poller([&] {
    winrt::init_apartment(winrt::apartment_type::multi_threaded);
    while (!g_quit) {
      Sleep((DWORD)std::max(20, g_pollMs.load()));
      if (g_quit) break;
      try {
        watcher.poll();
      } catch (...) {
      }
    }
  });

  // commands; the program ends when the app closes our stdin
  std::string line;
  while (!g_quit && std::getline(std::cin, line)) {
    while (!line.empty() && (line.back() == '\r' || line.back() == ' ')) line.pop_back();
    if (line == "quit") break;
    if (line == "windows" || line == "windows all") {
      g_includeTool = line == "windows all";
      listWindows();
    } else if (line.rfind("url ", 0) == 0) {
      readUrl((HWND)(intptr_t)_atoi64(line.c_str() + 4));
    } else if (line.rfind("poll ", 0) == 0) {
      g_pollMs = atoi(line.c_str() + 5);
    }
  }
  g_quit = true;
  poller.join();
  return 0;
}
