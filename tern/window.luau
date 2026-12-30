local MAX_SAFE_ID = 9007199254740991
local bridge = nil
local pendingPairs = {}
local boundPanes = {}
local reflectedFocus = {}
local clearReflections = nil

local function formatPaneId(pane)
	return string.format("%.0f", pane)
end

local function parseId(text)
	local id = tonumber(text)
	if id and id > 0 and id <= MAX_SAFE_ID and text == formatPaneId(id) then
		return id
	end
	return nil
end

local function isLivePane(cx, id)
	local pane = cx.session:pane(id)
	return pane ~= nil and pane.pane == id and (pane.kind == "terminal" or pane.kind == "agent")
		and pane.exited == nil and pane.error == nil
end

local function send(line)
	local child = bridge
	if child then
		-- An exit can close stdin before Tern delivers the exit callback.
		pcall(function()
			child:write(line .. "\n")
		end)
	end
end

local function sendPane(action, pane)
	send(action .. " " .. formatPaneId(pane))
end

local function closePane(pane)
	pendingPairs[pane] = nil
	boundPanes[pane] = nil
	sendPane("closed", pane)
end

local function selectPane(cx, pane, suffix)
	if not boundPanes[pane] or not isLivePane(cx, pane) then
		closePane(pane)
		return
	end

	local focused = cx.session:focused()
	if focused == pane then return end

	for text in string.gmatch(suffix, "%S+") do
		local sibling = parseId(text)
		if not sibling or sibling == focused then return end
	end

	cx.layout:focus(pane)
	reflectedFocus[pane] = (reflectedFocus[pane] or 0) + 1

	-- Tern delivers layout-induced focus events before the next turn's timers.
	-- Expire unmatched markers: some transitions (e.g. summoned panes) emit no event.
	if not clearReflections then
		clearReflections = tern.timer(0, function()
			table.clear(reflectedFocus)
			clearReflections = nil
		end)
	end
end

local function onBridgeLine(line, cx)
	if not cx then return end

	local action, paneText, suffix = string.match(line, "^(%l+) (%d+)(.*)$")
	if not paneText then return end
	if suffix ~= "" and string.sub(suffix, 1, 1) ~= " " then return end

	local pane = parseId(paneText)
	if not pane then return end

	if action == "verify" then
		local verification = string.match(suffix, "^ (%d+)$")
		if verification and parseId(verification) and cx.session:focused() == pane and isLivePane(cx, pane) then
			send("verified " .. paneText .. " " .. verification)
		end
	elseif action == "select" then
		selectPane(cx, pane, suffix)
	elseif suffix == "" then
		if action == "forget" then
			boundPanes[pane] = nil
		elseif action == "paired" and pendingPairs[pane] then
			pendingPairs[pane] = nil
			if not isLivePane(cx, pane) then
				closePane(pane)
				return
			end

			boundPanes[pane] = true
			cx:toast("success", "Paired with Firefox")
		elseif action == "refused" and pendingPairs[pane] then
			pendingPairs[pane] = nil
			cx:toast("warning", "No Firefox tab paired", "Choose Pair a tab… in Firefox’s Tab Tether popup, then retry here.")
		end
	end
end

local function startBridge(cx)
	local ok, child = pcall(tern.process.spawn, { "/usr/bin/python3", "-I", "bridge.py" }, {
		stdout = onBridgeLine,
		exit = function(_, exitCx)
			bridge = nil
			table.clear(pendingPairs)
			table.clear(boundPanes)
			if clearReflections then
				clearReflections:cancel()
				clearReflections = nil
			end
			table.clear(reflectedFocus)

			if exitCx then
				exitCx:toast("warning", "Firefox pairing helper disconnected", "Check your OMP Tab Tether installation, then pair again.")
			end
		end,
	})
	if ok then
		bridge = child
	else
		cx:toast("error", "Could not start the Firefox pairing helper", "Check that Python 3 and OMP Tab Tether are installed, then retry.")
	end
end

tern.command({
	id = "pair",
	title = "Pair with Firefox",
	run = function(cx)
		local pane = cx.session:focused()
		if not pane or not isLivePane(cx, pane) then
			cx:toast("warning", "Select a running terminal or agent pane first")
			return
		end

		if not bridge then
			startBridge(cx)
		end
		if bridge then
			pendingPairs[pane] = true
			sendPane("pair", pane)
		end
	end,
})

tern.on("focus", function(event)
	if not bridge then return end

	local count = reflectedFocus[event.pane]
	if count then
		if count == 1 then
			reflectedFocus[event.pane] = nil
		else
			reflectedFocus[event.pane] = count - 1
		end
		return
	end

	sendPane("focus", event.pane)
end)

tern.on("tab_closed", function(_, cx)
	if not cx.session:focused() then
		sendPane("focus", 0)
	end
end)

tern.on("pane_closed", function(event)
	closePane(event.pane)
	reflectedFocus[event.pane] = nil
end)

tern.on("unload", function()
	local child = bridge
	if child then
		child:close_stdin()
		child:kill()
	end
end)
