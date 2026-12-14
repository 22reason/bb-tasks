// The design's own line icons (24 px box, 1.75 stroke). Keyed by the names the
// app uses. Names missing here fall back to bb's icon set.
const list =
	'<path d="M9 6.5h11M9 12h11M9 17.5h11"/><circle cx="4.8" cy="6.5" r="1" fill="currentColor"/><circle cx="4.8" cy="12" r="1" fill="currentColor"/><circle cx="4.8" cy="17.5" r="1" fill="currentColor"/>';
const check = '<path d="m5 12.5 4.5 4.5L19 7.5"/>';
const ext = '<path d="M13.5 4.5h6v6M19.5 4.5l-8 8M17.5 14v5.5h-13v-13H10"/>';
const arrowr = '<path d="M5 12h14M13 6l6 6-6 6"/>';
const chat = '<path d="M4.5 5.5h15v10h-9l-4.5 3.5v-3.5h-1.5z"/>';
const lock =
	'<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/>';
const refresh =
	'<path d="M19.5 11.5a7.5 7.5 0 1 0-2.2 5.3"/><path d="M19.5 5v6.5H13"/>';
const ask =
	'<circle cx="12" cy="12" r="8.5"/><path d="M9.6 9.6a2.5 2.5 0 1 1 3.6 2.2c-.7.4-1.2.9-1.2 1.7v.3"/><circle cx="12" cy="16.8" r=".9" fill="currentColor" stroke="none"/>';
const alert =
	'<path d="M12 4 3 19.5h18z"/><path d="M12 10v4.2"/><circle cx="12" cy="16.9" r=".9" fill="currentColor" stroke="none"/>';

export const ICON_PATHS: Record<string, string> = {
	House: '<path d="m3.5 10 8.5-7 8.5 7M5.5 8.5v12h13v-12M9.5 20.5v-7h5v7"/>',
	MoreHorizontal:
		'<circle cx="5" cy="12" r="1" fill="currentColor"/><circle cx="12" cy="12" r="1" fill="currentColor"/><circle cx="19" cy="12" r="1" fill="currentColor"/>',
	Inbox:
		'<path d="M3.5 13.5h5l1.5 2.5h4l1.5-2.5h5"/><path d="M6 5.5h12l2.5 8v5h-17v-5z"/>',
	List: list,
	ListTodo:
		'<rect x="3.5" y="3.5" width="17" height="17" rx="4.5"/><path d="m8.2 12.2 2.6 2.6 5-5.6"/>',
	CirclePause: '<circle cx="12" cy="12" r="8.5"/><path d="M10 9v6M14 9v6"/>',
	GitBranch:
		'<circle cx="7" cy="5.5" r="2"/><circle cx="7" cy="18.5" r="2"/><circle cx="17" cy="7.5" r="2"/><path d="M7 7.5v9M17 9.5c0 4-4 3.5-9.5 7"/>',
	Settings2:
		'<circle cx="12" cy="12" r="3"/><path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M5.6 18.4l1.8-1.8M16.6 7.4l1.8-1.8"/>',
	ExternalLink: ext,
	ArrowRight: arrowr,
	ArrowLeft: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
	ArrowUp: '<path d="M12 18.5v-13M6.5 11 12 5.5l5.5 5.5"/>',
	X: '<path d="m6.5 6.5 11 11M17.5 6.5l-11 11"/>',
	RefreshCw: refresh,
	MessageSquare: chat,
	LockKeyhole: lock,
	Check: check,
	Link: '<path d="M10 7.5H8a4.5 4.5 0 0 0 0 9h2M14 7.5h2a4.5 4.5 0 0 1 0 9h-2M8.5 12h7"/>',
	Filter: '<path d="M4.5 5.5h15l-6 7v5.5l-3-1.5v-4z"/>',
	FileText:
		'<path d="M6.5 3.5h7.5l4 4v13h-11.5z"/><path d="M13.5 3.5v4.5h4.5M9.5 12.5h5M9.5 16h5"/>',
	Columns3:
		'<rect x="3.5" y="4.5" width="17" height="15" rx="3"/><path d="M9.2 4.5v15M14.8 4.5v15"/>',
	Clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
	Bot: '<circle cx="12" cy="8.5" r="3.8"/><path d="M4.5 20c1.4-3.6 4.2-5.5 7.5-5.5s6.1 1.9 7.5 5.5"/>',
	Search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>',
	GitPullRequest:
		'<circle cx="6.5" cy="6" r="2.2"/><circle cx="6.5" cy="18" r="2.2"/><circle cx="17.5" cy="18" r="2.2"/><path d="M6.5 8.2v7.6M17.5 15.8V10a3 3 0 0 0-3-3h-3.5"/><path d="m12.5 4.5-2 2.5 2 2.5"/>',
	CircleHelp: ask,
	TriangleAlert: alert,
	CircleAlert:
		'<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v5"/><circle cx="12" cy="16" r=".9" fill="currentColor" stroke="none"/>',
	ChevronDown: '<path d="m6 9.5 6 6 6-6"/>',
	ChevronRight: '<path d="m9.5 6 6 6-6 6"/>',
	Hash: '<path d="M5 9h14M5 15h14M10 4 8 20M16 4l-2 16"/>',
	Copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2.5"/><path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5"/>',
	MapPin:
		'<path d="M12 20.5s6.5-5.6 6.5-11a6.5 6.5 0 0 0-13 0c0 5.4 6.5 11 6.5 11z"/><circle cx="12" cy="9.5" r="2.3"/>',
	Hand: '<path d="M8 12V6.5a1.5 1.5 0 0 1 3 0V11M11 10V5a1.5 1.5 0 0 1 3 0v5M14 10V6.5a1.5 1.5 0 0 1 3 0V14a6.5 6.5 0 0 1-6.5 6.5c-2.4 0-3.7-1-5-2.6L3.8 15a1.5 1.5 0 0 1 2.3-1.9L8 15"/>',
	Paperclip:
		'<path d="m19 11.5-7.2 7.2a4.5 4.5 0 0 1-6.4-6.4l7.6-7.6a3 3 0 0 1 4.2 4.2l-7.4 7.4a1.5 1.5 0 0 1-2.1-2.1l6.8-6.8"/>',
	AlarmClock:
		'<circle cx="12" cy="13" r="7"/><path d="M12 9.5V13l2.2 1.6M4.5 5.5l3-2.5M19.5 5.5l-3-2.5"/>',
	Info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5"/><circle cx="12" cy="7.8" r=".9" fill="currentColor" stroke="none"/>',
};
