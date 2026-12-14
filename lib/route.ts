// The plugin panel's sub-paths. One parser, one builder, so links and pages agree.
export type Route =
	| { page: "home" }
	| { page: "inbox"; view: "waiting" | "answered"; selected: string | null }
	| {
			page: "tasks";
			projectId: string | null;
			view: "list" | "board";
	  }
	| { page: "task"; ref: string }
	| { page: "board"; channel: string | null; thread: string | null }
	| { page: "tree" }
	| { page: "setup" }
	| { page: "orders" }
	| { page: "missing" };

export function routeFrom(subPath: string): Route {
	let parts: string[];
	try {
		parts = subPath.split("/").filter(Boolean).map(decodeURIComponent);
	} catch {
		return { page: "missing" };
	}
	const [first, second, third] = parts;
	switch (first) {
		case undefined:
			return { page: "home" };
		case "inbox":
			return { page: "inbox", view: "waiting", selected: second ?? null };
		case "answered":
			return { page: "inbox", view: "answered", selected: second ?? null };
		case "tasks":
			return {
				page: "tasks",
				projectId: second && second !== "all" ? second : null,
				view: third === "board" ? "board" : "list",
			};
		case "task":
			return second ? { page: "task", ref: second } : { page: "missing" };
		case "board":
			if (second === "thread" && third)
				return { page: "board", channel: null, thread: third };
			return {
				page: "board",
				channel: second ? parts.slice(1).join("/") : null,
				thread: null,
			};
		case "tree":
		case "setup":
		case "orders":
			return { page: first };
		default:
			return { page: "missing" };
	}
}

const enc = encodeURIComponent;

export const paths = {
	home: () => "",
	inbox: (selected?: string | null) =>
		selected ? `inbox/${enc(selected)}` : "inbox",
	answered: (selected?: string | null) =>
		selected ? `answered/${enc(selected)}` : "answered",
	tasks: (projectId?: string | null, view: "list" | "board" = "list") =>
		`tasks/${projectId ? enc(projectId) : "all"}${view === "board" ? "/board" : ""}`,
	task: (ref: string) => `task/${enc(ref)}`,
	board: (channel?: string | null) =>
		channel ? `board/${channel.split("/").map(enc).join("/")}` : "board",
	boardThread: (id: string) => `board/thread/${enc(id)}`,
	tree: () => "tree",
	setup: () => "setup",
	orders: () => "orders",
};

export function pageTitle(route: Route, projectName?: string | null): string {
	switch (route.page) {
		case "home":
			return "Home";
		case "inbox":
			return route.view === "answered" ? "Answered" : "Inbox";
		case "tasks":
			return route.projectId ? (projectName ?? "Project") : "All tasks";
		case "task":
			return route.ref;
		case "board":
			return route.channel ? `Board: ${route.channel}` : "Board";
		case "tree":
			return "Threads";
		case "setup":
			return "Setup";
		case "orders":
			return "Standing orders";
		case "missing":
			return "Not found";
	}
}
