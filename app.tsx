import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { PLUGIN_ID } from "./shared/contract";
import {
	SettingsTasks,
	TasksPage,
	TasksSidebar,
	ThreadBadge,
	useRowBadges,
	useTasksPageTitle,
	useWaitingBadge,
} from "./app/nav";
import { InboxTab, TaskTab } from "./app/thread-tabs";
import { QueueRowBadge, useQueue } from "./components/tasks/queue-wait";
import "./app/tasks.css";

export default definePluginApp((app) => {
	app.slots.navPanel({
		id: "tasks",
		path: "tasks",
		title: "Tasks",
		icon: `${PLUGIN_ID}/task`,
		component: TasksPage,
		experimental_sidebar: TasksSidebar,
		experimental_useBadge: useWaitingBadge,
		experimental_usePageTitle: useTasksPageTitle,
	});
	app.slots.experimental_tab({
		context: { kind: "thread" },
		availability: "fixed",
		id: "task",
		title: "Task",
		icon: `${PLUGIN_ID}/task`,
		layout: "flush",
		component: TaskTab,
	});
	app.slots.experimental_tab({
		context: { kind: "thread" },
		availability: "fixed",
		id: "inbox",
		title: "Inbox",
		icon: `${PLUGIN_ID}/inbox`,
		layout: "flush",
		component: InboxTab,
	});
	app.slots.experimental_threadRowMetadata({
		id: "task",
		order: 20,
		useData: useRowBadges,
		component: ThreadBadge,
	});
	app.slots.experimental_threadRowMetadata({
		id: "queue",
		order: 21,
		useData: useQueue,
		component: QueueRowBadge,
	});
	app.slots.settingsSection({
		id: "tasks",
		title: "bb Tasks",
		description:
			"Main, project orchestrators and summary models, on open-board.",
		component: SettingsTasks,
	});
});
