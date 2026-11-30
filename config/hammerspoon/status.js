//////////////////////////////////////////////////////
// status: caffeine
//////////////////////////////////////////////////////
const status = hs.menubar.create()

status.setClickCallback(() => {
	if (hs.power.isSleepPrevented("display")) {
		hs.power.allowSleep("display")
	} else {
		hs.power.preventSleep("display")
	}
	render()
})
render()

function render() {
	status.title = hs.power.isSleepPrevented("display") ? "+" : "-"
}
