//////////////////////////////////////////////////////
// render
//////////////////////////////////////////////////////
// Enable: defaults write hs.userdefaults calendarEnabled -bool true
const calendarEnabled = hs.userdefaults.get("calendarEnabled") === true
const status = hs.menubar.create()

status.setClickCallback(() => {
	toggleCaffeine()
	render()
})
hs.timer.doEvery(30, render)
render()

function render() {
	const segments = [caffeineSegment(), ...(calendarEnabled ? [meetingSegment()] : [])].filter((s) => s.text)
	status.title = segments.map((s) => s.text).join(" ")
	status.titleColor = segments.some((s) => s.alert) ? HSColor.hex("#FF3B30") : null
}
//////////////////////////////////////////////////////
// caffeine
//////////////////////////////////////////////////////
function caffeineSegment() {
	return { text: hs.power.isSleepPrevented("display") ? "+" : "-" }
}

function toggleCaffeine() {
	if (hs.power.isSleepPrevented("display")) {
		hs.power.allowSleep("display")
	} else {
		hs.power.preventSleep("display")
	}
}
//////////////////////////////////////////////////////
// next meeting
//////////////////////////////////////////////////////
if (calendarEnabled) {
	hs.permissions.requestCalendars().then(render)
}

function meetingSegment() {
	if (!hs.permissions.checkCalendars()) {
		return { text: "cal?" }
	}

	const next = nextMeeting()
	if (!next) {
		return { text: "" }
	}

	const start = next.startDate
	if (start.toDateString() !== new Date().toDateString()) {
		const day = start.toLocaleDateString("en-US", { weekday: "short" })
		return { text: `${day} ${String(start.getHours()).padStart(2, "0")}:${String(start.getMinutes()).padStart(2, "0")}` }
	}

	const soonMinutes = 10
	const minutes = Math.ceil((start - Date.now()) / 60000)
	return { text: formatMinutes(minutes), alert: minutes <= soonMinutes }
}

function nextMeeting() {
	const now = new Date()
	const endOfWeek = new Date(now)
	endOfWeek.setHours(24 * 7, 0, 0, 0)

	try {
		return hs.eventkit
			.events(now, endOfWeek)
			.find((e) => !e.isAllDay && e.status !== "canceled" && e.availability !== "free" && e.startDate > now)
	} catch (err) {
		console.error(err.message)
		return null
	}
}

function formatMinutes(minutes) {
	if (minutes < 60) {
		return `${minutes}m`
	}
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}
