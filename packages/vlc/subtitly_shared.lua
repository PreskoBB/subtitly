-- Subtitly for VLC: helpers for the INTERFACE script (subtitly_intf.lua), which does get `os` and `io`.
-- (The menu extension gets neither on VLC 3; it is self-contained in subtitly.lua.)
-- Installed to <Subtitly home>\vlc\subtitly_shared.lua  (home = %APPDATA%\Subtitly, or $SUBTITLY_HOME).
--
-- The helper writes plain files that are read here: status.tsv (one line per recent film job) and labels.txt
-- (texts in the interface language). Reading files costs nothing; starting a process flashes a console window,
-- so the only process this script ever starts is the helper itself, once, when VLC starts and it is not running.

local M = {}

local DEFAULT_LABELS = {
  ["vlc.loaded"] = "Subtitles loaded",
  ["vlc.failed"] = "The subtitles could not be made: {why}",
  ["vlc.working"] = "Subtitly: {label}",
  ["vlc.nothingPlaying"] = "Open a film first, then try again.",
  ["vlc.notFile"] = "This only works with video files stored on this computer.",
  ["vlc.noHelper"] = "Subtitly could not be started. Open it once from the Start menu, then try again.",
  ["vlc.started"] = "Making subtitles. They will appear here by themselves when they are ready.",
  ["vlc.hint"] = "Need subtitles? Press F9",
  ["vlc.starting"] = "Starting Subtitly",
}

function M.home()
  local h = os.getenv("SUBTITLY_HOME")
  if h and h ~= "" then return h end
  return (os.getenv("APPDATA") or ".") .. "\\Subtitly"
end

function M.read_file(path)
  local f = io.open(path, "rb")
  if not f then return nil end
  local s = f:read("*a")
  f:close()
  return s
end

function M.trim(s)
  return ((s or ""):gsub("^%s+", ""):gsub("%s+$", ""))
end

function M.port()
  local p = tonumber(M.trim(M.read_file(M.home() .. "\\port")))
  return p or 47123
end

-- labels.txt: "key=value" lines in the helper's interface language (English when the file is missing)
local labels_cache, labels_at = nil, 0
function M.labels()
  local now = os.time()
  if labels_cache and now - labels_at < 5 then return labels_cache end
  local t = {}
  for k, v in pairs(DEFAULT_LABELS) do t[k] = v end
  local raw = M.read_file(M.home() .. "\\vlc\\labels.txt")
  if raw then
    for line in raw:gmatch("[^\r\n]+") do
      local k, v = line:match("^([%w%.]+)=(.*)$")
      if k then t[k] = v end
    end
  end
  labels_cache, labels_at = t, now
  return t
end

function M.label(key, params)
  local s = M.labels()[key] or DEFAULT_LABELS[key] or key
  if params then
    s = s:gsub("{(%w+)}", function(name) return params[name] or ("{" .. name .. "}") end)
  end
  return s
end

-- "file:///F:/My%20Films/a.mp4" and "F:\My Films\A.mp4" compare equal after this
function M.norm(uri)
  local s = uri or ""
  s = s:gsub("^[Ff][Ii][Ll][Ee]:///", "")
  s = s:gsub("^[Ff][Ii][Ll][Ee]://", "//")
  s = s:gsub("%%(%x%x)", function(h) return string.char(tonumber(h, 16)) end)
  s = s:gsub("\\", "/")
  return s:lower()
end

-- Start Subtitly (hidden, in the tray) when it is not running. launch.txt holds the full command line, e.g.
--   "C:\Program Files\Subtitly\Subtitly.exe" --background
-- and is written by the app when the VLC part of the setup is switched on.
function M.launch_helper()
  local line = M.trim(M.read_file(M.home() .. "\\launch.txt"))
  if line == "" then return end
  os.execute('start "" /B ' .. line)
end

-- Is the helper listening on its port? vlc.net.connect_tcp hands back a socket even when nobody listens (found in VLC
-- 3.0.21: port 9 gives 3, like a real connection), so only an answer proves it: ask the one call that needs no token.
-- (M.http is defined further down; this runs only after the whole file has loaded.)
function M.helper_up()
  return M.http("GET", "/api/ping") == 200
end

-- The helper's token (every call to its API carries it) and a plain HTTP/1.1 client over VLC's own sockets.
function M.token()
  return M.trim(M.read_file(M.home() .. "\\token"))
end

-- Returns the status code and the body, or nil when the helper is not reachable.
function M.http(method, path, body)
  local fd = vlc.net.connect_tcp("127.0.0.1", M.port())
  if not fd or fd < 0 then return nil end
  local req = method .. " " .. path .. " HTTP/1.1\r\nHost: 127.0.0.1:" .. M.port() ..
    "\r\nX-Subtitly-Token: " .. M.token() .. "\r\nConnection: close\r\n"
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

local function json_escape(s)
  return (s:gsub('[%c\\"]', function(c)
    if c == "\\" then return "\\\\" elseif c == '"' then return '\\"' end
    return string.format("\\u%04x", string.byte(c))
  end))
end

-- Start a job for this film (the same request the menu entry sends). Returns true or false.
function M.start_job(uri)
  local status = M.http("POST", "/api/jobs", '{"uri":"' .. json_escape(uri) .. '","source":"vlc"}')
  return status == 201 or status == 200
end

-- Tell the app a film opened: it decides whether to show its "Need subtitles?" bubble. Returns true when it answered.
function M.offer(uri)
  local status = M.http("POST", "/api/vlc/offer", '{"uri":"' .. json_escape(uri) .. '"}')
  return status == 200
end

-- One on/off setting out of the app's settings.json (no JSON parser in VLC's Lua: look for the key).
function M.setting_bool(name, default)
  local raw = M.read_file(M.home() .. "\\settings.json")
  if not raw then return default end
  local v = raw:match('"' .. name .. '"%s*:%s*(%a+)')
  if v == "true" then return true elseif v == "false" then return false end
  return default
end

-- status.tsv rows: id, state, percent, finished (epoch s), video uri, subtitle uri, label
function M.read_status()
  local rows = {}
  local raw = M.read_file(M.home() .. "\\vlc\\status.tsv")
  if not raw then return rows end
  for line in raw:gmatch("[^\r\n]+") do
    local f = {}
    for col in (line .. "\t"):gmatch("(.-)\t") do f[#f + 1] = col end
    if #f >= 7 then
      rows[#rows + 1] = { id = f[1], state = f[2], pct = tonumber(f[3]) or 0, finished = tonumber(f[4]) or 0, video = f[5], sub = f[6], label = f[7] }
    end
  end
  return rows
end

-- The newest status row for this film (status.tsv is newest first)
function M.status_for(uri)
  local key = M.norm(uri)
  for _, r in ipairs(M.read_status()) do
    if M.norm(r.video) == key then return r end
  end
  return nil
end

-- The interface script touches this every tick, so the helper (and the extension, through it) can tell it runs
function M.touch_alive()
  local f = io.open(M.home() .. "\\vlc\\intf.alive", "wb")
  if f then
    f:write(tostring(os.time()))
    f:close()
  end
end

return M
