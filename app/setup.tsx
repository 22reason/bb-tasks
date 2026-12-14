import { useEffect, useState } from "react";
import type {
	MigrationReport,
	ProjectWithCounts,
	SetupStatus,
} from "../shared/contract";
import type { ModelChoice, Registry } from "../shared/model";
import { errorText } from "../lib/format";
import { invalidate, useOverview, useRead } from "../hooks/data";
import type { Rpc } from "../hooks/data";
import {
	Button,
	CopyButton,
	ErrorNotice,
	Glyph,
	I,
	Loading,
	ProjectSquare,
} from "../components/tasks/parts";

type Catalog = {
	id: string;
	name: string;
	models: { id: string; reasoning: string[] }[];
}[];

export function ModelPicker({
	catalog,
	value,
	label,
	allowOff = false,
	onChange,
}: {
	catalog: Catalog;
	value: ModelChoice | null;
	label: string;
	allowOff?: boolean;
	onChange: (model: ModelChoice | null) => void;
}) {
	const options = catalog.flatMap((provider) =>
		provider.models.map((model) => ({
			key: `${provider.id}\u0000${model.id}`,
			providerId: provider.id,
			label: `${provider.name}: ${model.id}`,
			model,
		})),
	);
	const key = value ? `${value.providerId}\u0000${value.model}` : "";
	const current = options.find((option) => option.key === key);
	return (
		<span className="obt-model-picker">
			<select
				className="obt-select"
				aria-label={label}
				value={key}
				onChange={(event) => {
					const pick = options.find(
						(option) => option.key === event.target.value,
					);
					onChange(
						pick
							? {
									providerId: pick.providerId,
									model: pick.model.id,
									reasoningLevel: pick.model.reasoning[0] ?? null,
								}
							: null,
					);
				}}
			>
				<option value="">{allowOff ? "Off" : "Choose a model"}</option>
				{value && !current && <option value={key}>{value.model}</option>}
				{options.map((option) => (
					<option key={option.key} value={option.key}>
						{option.label}
					</option>
				))}
			</select>
			{value && current && current.model.reasoning.length > 0 && (
				<select
					className="obt-select"
					aria-label={`${label} reasoning`}
					value={value.reasoningLevel ?? ""}
					onChange={(event) =>
						onChange({ ...value, reasoningLevel: event.target.value || null })
					}
				>
					{current.model.reasoning.map((level) => (
						<option key={level} value={level}>
							{level}
						</option>
					))}
				</select>
			)}
		</span>
	);
}

/** Searches bb threads by title and hands back the one picked. */
export function ThreadPicker({
	label,
	current,
	onPick,
}: {
	label: string;
	current: string | null;
	onPick: (threadId: string | null) => void;
}) {
	const [query, setQuery] = useState("");
	const read = useRead(
		`threads.candidates:${query}`,
		(rpc) => rpc.call("threads.candidates", { query }),
		[],
		{ enabled: query.trim().length > 1 },
	);
	return (
		<span className="obt-thread-picker">
			<input
				className="obt-input"
				aria-label={label}
				placeholder={current ?? "Search threads by title"}
				value={query}
				onChange={(event) => setQuery(event.target.value)}
			/>
			{query.trim().length > 1 && read.data && (
				<ul className="obt-picker-results" aria-label={`${label} results`}>
					{read.data.threads.map((thread) => (
						<li key={thread.id}>
							<button
								type="button"
								className="obt-text-button"
								onClick={() => {
									onPick(thread.id);
									setQuery("");
								}}
							>
								{thread.title}{" "}
								<span className="obt-muted obt-mono">{thread.id}</span>
							</button>
						</li>
					))}
					{!read.data.threads.length && (
						<li className="obt-muted obt-small">No thread matches</li>
					)}
				</ul>
			)}
			{current && (
				<Button small variant="ghost" onClick={() => onPick(null)}>
					Clear
				</Button>
			)}
		</span>
	);
}

const Mark = ({ ok, text }: { ok: boolean; text: string }) => (
	<span className={`obt-mark ${ok ? "obt-ok" : "obt-bad"}`}>
		<Glyph kind={ok ? "ok" : "stuck"} size={12} />
		{text}
	</span>
);

function Report({ report }: { report: MigrationReport }) {
	return (
		<div className="obt-paper obt-report" aria-label="Import report">
			<p>
				{report.dryRun ? "Dry run" : "Import"} into{" "}
				<span className="obt-mono">{report.board}</span>: {report.written}{" "}
				written, {report.skipped} skipped, {report.failed.length} failed.
			</p>
			<p className={report.differences.length ? "obt-bad" : "obt-ok"}>
				{report.differences.length
					? `${report.differences.length} differences`
					: "Reconciled: no differences"}
			</p>
			{report.differences.length > 0 && (
				<ul className="obt-small obt-mono">
					{report.differences.slice(0, 20).map((difference) => (
						<li key={difference}>{difference}</li>
					))}
				</ul>
			)}
			{report.failed.length > 0 && (
				<ul className="obt-small">
					{report.failed.slice(0, 20).map((failure) => (
						<li key={failure.oldId}>
							<span className="obt-mono">{failure.oldId}</span>: {failure.error}
						</li>
					))}
				</ul>
			)}
			<p className="obt-small obt-muted">
				Full report:{" "}
				<code className="obt-mono obt-path">{report.reportPath}</code>
			</p>
		</div>
	);
}

type ProjectChange = {
	prefix?: string;
	color?: string;
	orchestrator?: string | null;
	expectOrchestrator?: string | null;
};

function ProjectRow({
	project,
	rpc,
}: {
	project: ProjectWithCounts;
	rpc: Rpc;
}) {
	const [prefix, setPrefix] = useState(project.prefix);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => setPrefix(project.prefix), [project.prefix]);
	const save = async (change: ProjectChange) => {
		try {
			setError(null);
			await rpc.call("projects.update", {
				projectId: project.projectId,
				...change,
			});
			invalidate(rpc, ["projects", "config"]);
		} catch (cause) {
			setError(errorText(cause));
		}
	};
	return (
		<li className="obt-setup-project">
			<ProjectSquare color={project.color} />
			<strong className="obt-truncate">{project.name}</strong>
			<label className="obt-small">
				Prefix
				<input
					className="obt-input obt-mono"
					aria-label={`${project.name} prefix`}
					value={prefix}
					maxLength={10}
					onChange={(event) => setPrefix(event.target.value.toUpperCase())}
					onBlur={() => prefix !== project.prefix && void save({ prefix })}
				/>
			</label>
			<label className="obt-small">
				Color
				<input
					type="color"
					aria-label={`${project.name} color`}
					value={project.color}
					onChange={(event) => void save({ color: event.target.value })}
				/>
			</label>
			<span className="obt-small">
				Orchestrator{" "}
				<ThreadPicker
					label={`${project.name} orchestrator`}
					current={project.orchestrator}
					onPick={(threadId) =>
						void save({
							orchestrator: threadId,
							expectOrchestrator: project.orchestrator,
						})
					}
				/>
			</span>
			<span className="obt-muted obt-small">
				{project.open} open, {project.waiting} waiting
			</span>
			{error && (
				<span className="obt-bad obt-small" role="alert">
					{error}
				</span>
			)}
		</li>
	);
}

function Registration({
	registry,
	projects,
	rpc,
}: {
	registry: Registry;
	projects: ProjectWithCounts[];
	rpc: Rpc;
}) {
	const catalog = useRead(
		"providers.catalog",
		(rpc) => rpc.call("providers.catalog", null),
		[],
	);
	const providers = catalog.data?.providers ?? [];
	const [error, setError] = useState<string | null>(null);
	const config = registry.config;
	const write = async (run: () => Promise<unknown>) => {
		try {
			setError(null);
			await run();
			invalidate(rpc, ["config", "projects"]);
		} catch (cause) {
			setError(errorText(cause));
		}
	};
	const [mainProject, setMainProject] = useState(projects[0]?.projectId ?? "");
	return (
		<section className="obt-section" aria-label="Main and projects">
			<h2 className="obt-h2">Main and projects</h2>
			{error && <ErrorNotice error={error} title="Not saved" />}
			<div className="obt-kv">
				<span>Main</span>
				<span className="obt-row">
					<span className="obt-mono">{config.main ?? "Not chosen"}</span>
					<ThreadPicker
						label="Main thread"
						current={config.main}
						onPick={(threadId) =>
							void write(() => rpc.call("main.assign", { threadId }))
						}
					/>
				</span>
			</div>
			{!config.main && (
				<div className="obt-kv">
					<span>New Main</span>
					<span className="obt-row">
						<select
							className="obt-select"
							aria-label="Project for a new Main"
							value={mainProject}
							onChange={(event) => setMainProject(event.target.value)}
						>
							{projects.map((project) => (
								<option key={project.projectId} value={project.projectId}>
									{project.name}
								</option>
							))}
						</select>
						<Button
							small
							disabled={!mainProject}
							onClick={() =>
								void write(() =>
									rpc.call("main.create", {
										projectId: mainProject,
										...(config.mainModel ? { model: config.mainModel } : {}),
									}),
								)
							}
						>
							Start Main
						</Button>
					</span>
				</div>
			)}
			<div className="obt-kv">
				<span>Main model</span>
				<ModelPicker
					catalog={providers}
					label="Main model"
					value={config.mainModel}
					onChange={(model) =>
						void write(() => rpc.call("main.setModel", { model }))
					}
				/>
			</div>
			<div className="obt-kv">
				<span>Summaries</span>
				<ModelPicker
					catalog={providers}
					label="Summary model"
					allowOff
					value={config.summaryModel}
					onChange={(summaryModel) =>
						void write(() => rpc.call("config.update", { summaryModel }))
					}
				/>
			</div>
			<ul className="obt-setup-projects" aria-label="Projects">
				{projects.map((project) => (
					<ProjectRow key={project.projectId} project={project} rpc={rpc} />
				))}
			</ul>
			{!config.setupDone && (
				<Button
					variant="primary"
					onClick={() =>
						void write(() => rpc.call("config.update", { setupDone: true }))
					}
				>
					Finish setup
				</Button>
			)}
		</section>
	);
}

const SWITCHES = [
	{
		id: "rules",
		label: "Channel rules",
		hint: "OB refuses items without a valid bb.ask block.",
	},
	{
		id: "watchers",
		label: "Watchers",
		hint: "OB queues the user's answers for the notifier.",
	},
	{
		id: "notifier",
		label: "Notifier",
		hint: "Delivers your answers to the asking thread.",
	},
	{
		id: "agents",
		label: "Agent access",
		hint: "Main and the orchestrators get the board env and skill.",
	},
	{
		id: "summaries",
		label: "Summaries",
		hint: "Summarizes work tasks with the summary model, in threads of its own.",
	},
] as const;

export function SetupPage({ firstRun = false }: { firstRun?: boolean }) {
	const overview = useOverview();
	const status = useRead<SetupStatus>(
		"setup.status",
		(rpc) => rpc.call("setup.status", null),
		["setup"],
	);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [report, setReport] = useState<MigrationReport | null>(null);
	const [scratch, setScratch] = useState("bb-scratch");
	const rpc = status.rpc;
	const run = async (name: string, action: () => Promise<unknown>) => {
		setBusy(name);
		setError(null);
		try {
			const result = await action();
			if (result && typeof result === "object" && "reportPath" in result)
				setReport(result as MigrationReport);
			invalidate(rpc, ["setup", "config", "projects"]);
			void status.refetch();
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(null);
		}
	};
	const data = status.data;
	return (
		<div className="obt-page obt-setup">
			<div className="obt-page-head">
				<h1 className="obt-h1">Setup</h1>
				{firstRun && (
					<span className="obt-muted obt-small">
						Connect the board, then choose Main. Nothing reaches agents until
						you turn it on.
					</span>
				)}
			</div>
			{error && <ErrorNotice error={error} title="That didn't work" />}
			{status.error && !data && (
				<ErrorNotice
					error={status.error}
					retry={() => void status.refetch()}
					title="Couldn't read the setup status"
				/>
			)}
			{!data && !status.error && <Loading text="Checking the board…" />}
			{data && (
				<>
					<section className="obt-section" aria-label="Board">
						<h2 className="obt-h2">Board</h2>
						<div className="obt-kv">
							<span>Settings</span>
							<span className="obt-row obt-wrap">
								{Object.entries(data.settings).map(([name, state]) => (
									<Mark
										key={name}
										ok={state === "set"}
										text={`${name} ${state}`}
									/>
								))}
							</span>
						</div>
						<div className="obt-kv">
							<span>Board</span>
							<Mark ok={data.board === "ready"} text={data.board} />
						</div>
						<div className="obt-kv">
							<span>Schemas</span>
							<span className="obt-row obt-wrap">
								{Object.entries(data.schemas).map(([name, state]) => (
									<Mark
										key={name}
										ok={state === "registered"}
										text={`${name} ${state}`}
									/>
								))}
								{!Object.keys(data.schemas).length && (
									<span className="obt-muted">None yet</span>
								)}
							</span>
						</div>
						<div className="obt-kv">
							<span>Feed</span>
							<Mark
								ok={data.live === "live"}
								text={data.live.replace("_", " ")}
							/>
						</div>
						<Button
							variant="primary"
							small
							disabled={busy !== null}
							onClick={() =>
								void run("provision", () => rpc.call("setup.provision", null))
							}
						>
							{busy === "provision" ? "Provisioning…" : "Provision the board"}
						</Button>
						<p className="obt-small obt-muted">
							Registers the schemas and the config, orders and project roots.
							Safe to run again. Rules stay off.
						</p>
					</section>

					<section className="obt-section" aria-label="Switches">
						<h2 className="obt-h2">Switches</h2>
						{SWITCHES.map((item) => {
							const on = data[item.id] === "on";
							return (
								<div className="obt-kv" key={item.id}>
									<span>
										{item.label}
										<span className="obt-small obt-muted"> {item.hint}</span>
									</span>
									<button
										type="button"
										role="switch"
										aria-checked={on}
										aria-label={item.label}
										className="obt-switch"
										disabled={busy !== null}
										onClick={() =>
											void run(item.id, () =>
												rpc.call("setup.switch", { [item.id]: !on }),
											)
										}
									>
										<span>{on ? "On" : "Off"}</span>
									</button>
								</div>
							);
						})}
					</section>

					<section className="obt-section" aria-label="MCP">
						<h2 className="obt-h2">MCP for Claude Code</h2>
						<p className="obt-small obt-muted">
							Run this once on each machine that runs Main or an orchestrator.
							It holds no token; the thread's env does.
						</p>
						<div className="obt-step-command">
							<pre className="obt-mono">
								<code>{data.mcpCommand}</code>
							</pre>
							<CopyButton label="MCP command" value={data.mcpCommand} />
						</div>
					</section>

					<section className="obt-section" aria-label="Import">
						<h2 className="obt-h2">Import from bb Tasks</h2>
						<p className="obt-small obt-muted">
							{data.import.lastRun
								? `Last run ${new Date(data.import.lastRun).toLocaleString()}: ${data.import.ok ? "ok" : "failed"}.`
								: "Not run yet."}{" "}
							Reads a copy of the old database; the old one is never written.
						</p>
						<div className="obt-row obt-wrap">
							<label className="obt-small">
								Scratch board{" "}
								<input
									className="obt-input obt-mono"
									aria-label="Scratch board"
									value={scratch}
									onChange={(event) => setScratch(event.target.value)}
								/>
							</label>
							<Button
								small
								disabled={busy !== null}
								onClick={() =>
									void run("dry", () =>
										rpc.call("setup.import", { dryRun: true, board: scratch }),
									)
								}
							>
								{busy === "dry" ? "Running…" : "Dry run"}
							</Button>
							<Button
								small
								disabled={busy !== null}
								onClick={() =>
									void run("reconcile", () =>
										rpc.call("setup.reconcile", { board: scratch }),
									)
								}
							>
								Reconcile scratch
							</Button>
							<Button
								small
								variant="danger"
								disabled={busy !== null}
								onClick={() =>
									void run("import", () =>
										rpc.call("setup.import", { dryRun: false }),
									)
								}
							>
								{busy === "import" ? "Importing…" : "Import into bb"}
							</Button>
						</div>
						{report && <Report report={report} />}
						{!report && data.import.report && (
							<p className="obt-small obt-muted">{data.import.report}</p>
						)}
					</section>
				</>
			)}
			{overview.data && (
				<Registration
					registry={overview.data.registry}
					projects={overview.data.projects}
					rpc={rpc}
				/>
			)}
			<p className="obt-small obt-muted">
				<I name="Info" size={12} /> Tokens live in the plugin's secret settings
				and never reach this page.
			</p>
		</div>
	);
}
