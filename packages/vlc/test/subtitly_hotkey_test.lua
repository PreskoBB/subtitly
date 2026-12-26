-- TEST HARNESS ONLY. Run by packages/helper/test/vlc-headless.test.ts (never by hand, never on screen):
--   vlc.exe -I dummy --ignore-config --vout=dummy --aout=dummy --no-audio --extraintf=luaintf --lua-intf=subtitly_hotkey_test
-- with VLC_DATA_PATH and SUBTITLY_HOME pointing into a temporary folder, so nothing of the person's VLC or of Subtitly is touched.
--
-- It plays the part of the person: opens a film, "presses" F9 and lets the real interface script (dofile'd at the end) do
-- everything else. VLC's dummy interface sends no key events, so the key press is made the way VLC's own interfaces make it:
-- the key code is written to the "key-pressed" variable of the libvlc object, which is what the interface script watches.
local clip = os.getenv("SUBTITLY_TEST_CLIP")
local sub = os.getenv("SUBTITLY_TEST_SUB")
local home = os.getenv("SUBTITLY_HOME")
local t0 = os.time()
local phase = 0
local again = false
local KEY_F9 = 0x002F0000
local KEY_F8 = 0x002E0000

local function log(s) vlc.msg.info("SUBTITLY-TEST " .. s) end

local function sub_streams()
  local item = vlc.input.item()
  if not item then return 0 end
  local n = 0
  for _, t in pairs(item:info()) do
    local ty = t["Type"]
    if ty and tostring(ty):lower():find("subtitle") then n = n + 1 end
  end
  return n
end

SUBTITLY_TEST_HOOK = function(S)
  local now = os.time() - t0
  if now >= 60 then log("timeout") vlc.misc.quit() return end
  if phase == 0 and now >= 1 then
    phase = 1
    vlc.playlist.clear()
    vlc.playlist.add({ { path = clip, name = "clip" } })
    vlc.playlist.play()
    log("playing " .. clip)
  end
  local item = vlc.input.item()
  if not item then return end
  -- the film has been open for a while: the interface script has offered it by now (the test server records that)
  if phase == 1 and now >= 9 then
    phase = 2
    log("subtitle streams before: " .. sub_streams())
    -- another key first: nothing may happen
    vlc.var.set(vlc.object.libvlc(), "key-pressed", KEY_F8)
    log("pressed F8")
  end
  if phase == 2 and now >= 11 then
    phase = 3
    vlc.var.set(vlc.object.libvlc(), "key-pressed", KEY_F9)
    log("pressed F9")
  end
  -- the same key again, with no other key in between: a second try has to work too
  if phase == 3 and not again and now >= 13 then
    again = true
    vlc.var.set(vlc.object.libvlc(), "key-pressed", KEY_F9)
    log("pressed F9 again")
  end
  -- the app finished the job: the status file says so and names the subtitle file
  if phase == 3 and now >= 15 then
    phase = 4
    local f = io.open(home .. "\\vlc\\status.tsv", "wb")
    local uri = item:uri()
    f:write("job1\tdone\t100\t" .. tostring(os.time()) .. "\t" .. uri .. "\t" .. sub .. "\tSubtitles loaded\n")
    f:close()
    log("status written for " .. uri)
  end
  -- long enough for the on-screen fallback (12 s after the film opened) to show when the app is not running
  if phase == 4 and now >= 26 then
    phase = 5
    log("subtitle streams after: " .. sub_streams())
    log("finished")
    vlc.misc.quit()
  end
end

dofile(os.getenv("SUBTITLY_TEST_INTF"))
