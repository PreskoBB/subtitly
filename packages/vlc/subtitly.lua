-- Subtitly for VLC: View menu entry "Subtitly: make subtitles" (the text follows the helper's interface language).
-- Installed as %APPDATA%\vlc\lua\extensions\subtitly.lua.
--
-- VLC 3 gives extensions NO `os` and NO `io` (checked on 3.0.21: descriptor() fails on os.getenv), and a ~10 s
-- watchdog with no timers. So this file is self-contained and talks to the helper with plain HTTP over vlc.net:
--   * it only STARTS the job (POST /api/jobs) and shows the status (GET /api/vlc/status);
--   * the token, the port and the texts below are written into this file by the installer / the helper
--     (the lines tagged @token, @port and the @labels block), because there is no file to read them from;
--   * the finished subtitles are loaded into the film by the interface script (subtitly_intf.lua), or by the
--     Refresh button when the helper reports that script is not running.

local TOKEN = "" -- @token
local PORT = 47123 -- @port
-- @labels begin
local L = {
  ["vlc.title"] = "Subtitly — make subtitles",
  ["vlc.nothingPlaying"] = "Open a film first, then try again.",
  ["vlc.notFile"] = "This only works with video files stored on this computer.",
  ["vlc.noHelper"] = "Subtitly could not be started. Open it once from the Start menu, then try again.",
  ["vlc.started"] = "Making subtitles. They will appear here by themselves when they are ready.",
  ["vlc.refresh"] = "Refresh",
  ["vlc.close"] = "Close",
  ["vlc.loaded"] = "Subtitles loaded",
}
-- @labels end

-- The logo as PNG bytes (written by tools/embed-vlc-icon.mjs). VLC 3 shows an extension's icon only in
-- Tools > Plugins and extensions; the View menu entry itself is text only.
-- @icon begin
local ICON = "\137PNG\013\010\026\010\000\000\000\013IHDR\000\000\000 \000\000\000 \008\006\000\000\000szz\244\000\000\0019IDATx\218\237W1\010\1940\020\205\156\027\184\245\024\222\192#d\201P\028\188\130\131\147C7\161\139\008\158App\016gW\133\226\160soP\151\206\145'\253Pcb\196F\163\210\015o)\237{/\255\255&\249\140\213\130K\017q)R.E\198\165P\158\145U\220\0173\005\151\034\230R\020o\016\214\001\141\216$\174>\140\184\158\246\034\128\129\226Z\142\170.*\016Rfk\184\238h\168\146\229\194\011\192ekL\166?\236\012\250j{:*\223\001Np\235zw\006H\252\092\150j\186Y7^=8\192E&\030\026@\170H\220\228\246U\128\139L\232\229\1841\000\199\008\184\246\221p\224D@\195i@\127\201\007l\220\173\001\167\001\145N^\254\245\240\237\239\027h{\224\153\018\028\242\252O\012\012\2303\235\158\221\020t\198@\195j\160\190g\195\169\143\243\000\028\180z\211\025sw\026R\022\222\017\250\234\141\006\128^2V\171\253\206\1550\184\192i\210b\001\175cn\003T\191&p\245\017{\230\215i\018\174M\141=\154\130>\144\129\236+\174\229a\007\147\224\163\217W\012\167!\199\243\0115-\171\0258I\188\240\000\000\000\000IEND\174B`\130"
-- @icon end

local function label(key)
  return L[key] or key
end

-- Minimal HTTP/1.1 client: returns the status code and the body, or nil when the helper is not reachable.
local function http(method, path, body)
  local fd = vlc.net.connect_tcp("127.0.0.1", PORT)
  if not fd or fd < 0 then return nil end
  local req = method .. " " .. path .. " HTTP/1.1\r\nHost: 127.0.0.1:" .. PORT ..
    "\r\nX-Subtitly-Token: " .. TOKEN .. "\r\nConnection: close\r\n"
  if body then req = req .. "Content-Type: application/json\r\nContent-Length: " .. #body .. "\r\n" end
  req = req .. "\r\n" .. (body or "")
  vlc.net.send(fd, req)
  local reply = ""
  for _ = 1, 64 do
    vlc.net.poll({ [fd] = vlc.net.POLLIN })
    local chunk = vlc.net.recv(fd, 8192)
    if not chunk or chunk == "" then break end
    reply = reply .. chunk
  end
  vlc.net.close(fd)
  local status = tonumber(reply:match("^HTTP/%d%.%d (%d+)"))
  local text = reply:match("\r\n\r\n(.*)$") or ""
  return status, text
end

local function urlencode(s)
  local out = s:gsub("[^%w%-%._~]", function(c) return string.format("%%%02X", string.byte(c)) end)
  return out
end

-- Start a job for the film VLC is playing. Returns true, or false + "nohelper".
-- (global so the test harness can call the exact code the menu entry runs)
function subtitly_start_job(uri)
  if TOKEN == "" then return false, "nohelper" end
  local safe = uri:gsub('[\\"]', "")
  local status = http("POST", "/api/jobs", '{"uri":"' .. safe .. '","source":"vlc"}')
  if status == 201 or status == 200 then return true end
  return false, "nohelper"
end

-- "id TAB state TAB percent TAB label TAB subtitleUri TAB interfaceScriptRunning", or nil
function subtitly_status(uri)
  local status, text = http("GET", "/api/vlc/status?uri=" .. urlencode(uri))
  if status ~= 200 then return nil end
  local f = {}
  for col in (text:gsub("[\r\n]+$", "") .. "\t"):gmatch("(.-)\t") do f[#f + 1] = col end
  if #f < 6 then return nil end
  return { id = f[1], state = f[2], pct = tonumber(f[3]) or 0, label = f[4], sub = f[5], intf = f[6] == "1" }
end

local dlg = nil
local status_widget = nil
local film_uri = nil
local loaded_here = {}

function descriptor()
  return {
    title = label("vlc.title"),
    version = "0.1",
    author = "Subtitly",
    shortdesc = label("vlc.title"),
    description = "Makes subtitles for the film that is playing, with Subtitly. You can also press F9 while a film plays.",
    icon = ICON,
    capabilities = {},
  }
end

local function show_status()
  if not (status_widget and film_uri) then return end
  local r = subtitly_status(film_uri)
  status_widget:set_text(r and r.label or label("vlc.started"))
  -- when the interface script is not running, load finished subtitles from here
  if r and r.state == "done" and r.sub ~= "-" and not r.intf and not loaded_here[r.id] then
    loaded_here[r.id] = true
    vlc.input.add_subtitle_mrl(r.sub, true)
  end
  if dlg then dlg:update() end
end

function click_refresh()
  show_status()
end

function click_close()
  vlc.deactivate()
end

function activate()
  dlg = vlc.dialog(label("vlc.title"))
  local item = vlc.input.item()
  local message
  if not item then
    message = label("vlc.nothingPlaying")
  else
    local uri = item:uri() or ""
    if not uri:match("^[Ff][Ii][Ll][Ee]://") then
      message = label("vlc.notFile")
    else
      film_uri = uri
      message = subtitly_start_job(uri) and label("vlc.started") or label("vlc.noHelper")
      pcall(function() vlc.osd.message(message, vlc.osd.channel_register(), "bottom-left", 4000000) end)
    end
  end
  dlg:add_label(message, 1, 1, 3, 1)
  if film_uri then
    status_widget = dlg:add_label("", 1, 2, 3, 1)
    show_status()
  end
  dlg:add_button(label("vlc.refresh"), "click_refresh", 1, 3, 1, 1)
  dlg:add_button(label("vlc.close"), "click_close", 2, 3, 1, 1)
  dlg:update()
end

function deactivate()
  if dlg then
    dlg:delete()
    dlg = nil
  end
  status_widget = nil
  film_uri = nil
end

function close()
  vlc.deactivate()
end
