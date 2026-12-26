-- Subtitly for VLC: interface script. Installed as %APPDATA%\vlc\lua\intf\subtitly.lua and enabled with
--   extraintf=luaintf   and   lua-intf=subtitly   in vlcrc (the installer does this).
--
-- What it does while VLC runs:
--   * every ~2 seconds it reads the helper's status file. When a job for the film that is playing has finished, it
--     loads the subtitles into the running film (vlc.input.add_subtitle_mrl: the plain add_subtitle() silently does
--     nothing on VLC 3.0.x) and says so on screen. While a job is running it shows the progress now and then;
--   * when a film opens it tells the Subtitly app, which may show its small clickable "Need subtitles?" bubble (once for
--     each film, only when the film has no subtitles in the person's language). Only when the app is not running does
--     it fall back to a line of on-screen text that names the key;
--   * F9 starts the subtitles for the film that is playing. VLC 3 Lua cannot register a hotkey, but every key the
--     interface sees is stored in the "key-pressed" variable of the libvlc object, which is polled here. F9 is free in
--     VLC 3 (F1-F8 are bookmarks, F11 is full screen) and, unlike a letter key, is the same on every keyboard layout.

local function home()
  local h = os.getenv("SUBTITLY_HOME")
  if h and h ~= "" then return h end
  return (os.getenv("APPDATA") or ".") .. "\\Subtitly"
end

local ok, S = pcall(dofile, home() .. "\\vlc\\subtitly_shared.lua")
if not ok or type(S) ~= "table" then
  vlc.msg.err("subtitly: cannot load subtitly_shared.lua: " .. tostring(S))
  return
end

local KEY_F9 = 0x002F0000 -- vlc_actions.h: KEY_F1 is 0x00270000 and the function keys follow in order

local channel = nil
local function osd(text)
  vlc.msg.info("subtitly: on-screen text: " .. tostring(text))
  pcall(function()
    channel = channel or vlc.osd.channel_register()
    vlc.osd.message(text, channel, "bottom-left", 4000000)
  end)
end

local loaded = {}        -- job id + film -> true once handled in this VLC session
local last_osd = {}      -- job id -> os.time() of the last progress message
local seen_uri, seen_since = nil, 0
local offer_state = {}   -- normalised film uri -> "pending" | "done" (one offer for each film in a VLC session)
local pending_start = nil -- { uri =, until_ = } a hotkey press that waits for the app to come up

local function is_file_uri(uri)
  return uri ~= nil and uri:match("^[Ff][Ii][Ll][Ee]://") ~= nil
end

-- the film is open: offer subtitles (the app decides whether the bubble is needed and shows it)
local function try_offer(uri, now)
  local key = S.norm(uri)
  if offer_state[key] == "done" or not offer_state[key] then return end
  if not S.setting_bool("vlcOffer", true) then
    offer_state[key] = "done"
    return
  end
  if S.helper_up() then
    offer_state[key] = "done"
    local ok_, answered = pcall(S.offer, uri)
    vlc.msg.dbg("subtitly: offer -> " .. tostring(ok_) .. " " .. tostring(answered))
  elseif now - seen_since >= 12 then
    -- the app is not running (and did not come up within a few seconds): the only thing left is the on-screen text
    offer_state[key] = "done"
    osd(S.label("vlc.hint"))
  end
end

-- F9: start the subtitles for the film that is playing
local function on_hotkey()
  local item = vlc.input.item()
  if not item then return osd(S.label("vlc.nothingPlaying")) end
  local uri = item:uri()
  if not is_file_uri(uri) then return osd(S.label("vlc.notFile")) end
  if S.helper_up() then
    pending_start = nil
    osd(S.start_job(uri) and S.label("vlc.started") or S.label("vlc.noHelper"))
  else
    -- start the app and send the request as soon as it answers
    pcall(S.launch_helper)
    pending_start = { uri = uri, until_ = os.time() + 25 }
    osd(S.label("vlc.starting"))
  end
end

local libvlc = vlc.object.libvlc()
local last_key = libvlc and vlc.var.get(libvlc, "key-pressed") or 0
local function poll_key()
  if not libvlc then return end
  local k = vlc.var.get(libvlc, "key-pressed")
  if k ~= last_key then
    last_key = k
    if k == KEY_F9 then
      -- VLC keeps the last key here for good, so a second F9 would look like no key at all: take it away before the work.
      -- No key has the number 0, so VLC's own hotkeys do nothing with it.
      pcall(vlc.var.set, libvlc, "key-pressed", 0)
      last_key = vlc.var.get(libvlc, "key-pressed")
      on_hotkey()
    end
  end
end

local function tick()
  S.touch_alive()
  if SUBTITLY_TEST_HOOK then pcall(SUBTITLY_TEST_HOOK, S) end -- only ever set by the test harness
  local now = os.time()
  if pending_start then
    if now > pending_start.until_ then
      pending_start = nil
      osd(S.label("vlc.noHelper"))
    elseif S.helper_up() then
      local uri = pending_start.uri
      pending_start = nil
      osd(S.start_job(uri) and S.label("vlc.started") or S.label("vlc.noHelper"))
    end
  end
  local item = vlc.input.item()
  if not item then
    seen_uri = nil
    return
  end
  local uri = item:uri()
  if not uri then return end
  if uri ~= seen_uri then
    seen_uri = uri
    seen_since = now
    if is_file_uri(uri) and offer_state[S.norm(uri)] == nil then offer_state[S.norm(uri)] = "pending" end
  end
  -- give VLC a few seconds to settle (and to pick up a subtitle file next to the film) before offering
  if is_file_uri(uri) and now - seen_since >= 4 then try_offer(uri, now) end
  local key = S.norm(uri)
  for _, r in ipairs(S.read_status()) do
    if S.norm(r.video) == key then
      local id = r.id .. "|" .. key
      if r.state == "running" or r.state == "queued" then
        if now - (last_osd[r.id] or 0) >= 12 then
          last_osd[r.id] = now
          osd(S.label("vlc.working", { label = r.label }))
        end
      elseif r.state == "done" and r.sub ~= "-" and not loaded[id] and r.finished >= seen_since - 5 then
        -- only jobs that finished while this film was open: otherwise VLC has already picked the file up itself
        loaded[id] = true
        local added = vlc.input.add_subtitle_mrl(r.sub, true)
        vlc.msg.dbg("subtitly: add_subtitle_mrl(" .. r.sub .. ") -> " .. tostring(added))
        osd(S.label("vlc.loaded"))
      elseif r.state == "error" and not loaded[id] and r.finished >= seen_since - 5 then
        loaded[id] = true
        osd(r.label)
      end
    end
  end
end

vlc.msg.info("subtitly: interface script running")
-- make sure the helper is up (once, when VLC starts); the menu extension cannot start processes
if not S.helper_up() then pcall(S.launch_helper) end
-- VLC 3 has no vlc.misc.should_die(): the thread is simply cancelled in mwait when VLC exits.
-- The key is looked at four times a second, the files and the app twice as slowly as before: once every 2 seconds.
local next_tick = 0
while true do
  local good, err = pcall(poll_key)
  if not good then vlc.msg.dbg("subtitly: " .. tostring(err)) end
  if vlc.misc.mdate() >= next_tick then
    next_tick = vlc.misc.mdate() + 2000000
    good, err = pcall(tick)
    if not good then vlc.msg.dbg("subtitly: " .. tostring(err)) end
  end
  vlc.misc.mwait(vlc.misc.mdate() + 250000)
end
