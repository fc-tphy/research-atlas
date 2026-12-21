#!/bin/sh
# OpenSSH owns the prompt. Pass it as data, never as AppleScript source.
exec /usr/bin/osascript - "$1" "$SSH_ASKPASS_PROMPT" <<'APPLESCRIPT'
on run argv
    set promptText to item 1 of argv
    if (item 2 of argv is "confirm") or (promptText contains "(yes/no") then
        display dialog promptText with title "Research Atlas · SSH" buttons {"Cancel", "Trust"} default button "Cancel" cancel button "Cancel" with icon caution
        return "yes"
    end if
    set answer to display dialog promptText with title "Research Atlas · SSH" default answer "" with hidden answer buttons {"Cancel", "OK"} default button "OK" cancel button "Cancel"
    return text returned of answer
end run
APPLESCRIPT
