import { ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { get_full_path } from '@/helpers/instance'
import { install_create_instance } from '@/helpers/install'
import {
	parseReleaseDateMs,
	resolveImageUrl,
	type Dr3shServer,
	type Dr3shVersion,
} from './use-dr3sh-launcher'

export interface Dr3shDonePayload {
	opId: string
	serverId: string
	ok: boolean
	version?: string | null
	instanceId?: string | null
	instancePath?: string | null
	instance_id?: string | null
	instance_path?: string | null
	migrationNotice?: boolean
}

export interface PreloadStatusDto {
	preloaded: boolean
	version?: string | null
	release_date?: string | null
	locked_mods_count: number
}

export type UnifiedModpackAction =
	| 'running'
	| 'maintenance'
	| 'disabled'
	| 'preloaded'
	| 'preload'
	| 'countdown'
	| 'activate'
	| 'repair'
	| 'update'
	| 'download'
	| 'play'

export interface DownloadProgress {
	phase: 'idle' | 'preparing' | 'downloading' | 'verifying' | 'extracting' | 'applying' | 'finishing'
	percent: number
	phaseText: string
	stageLabel: string
	stepIndex: number
	downloadedBytes: number
	totalBytes: number
	downloadedFormatted: string
	totalFormatted: string
	speedFormatted: string
	etaSeconds?: number | null
	etaFormatted: string
	filesDone: number | null
	filesTotal: number | null
	attempt?: number
}

export interface Dr3shLastError {
	code: string
	op_id: string
	message: string
	details: string
}

export interface Dr3shServerStateEntry {
	server_id: string
	instance_id: string | null
	instance_path: string | null
	installed_version: string | null
	state:
		| 'not_installed'
		| 'preparing'
		| 'downloading'
		| 'verifying'
		| 'extracting'
		| 'applying'
		| 'installed'
		| 'recovering'
		| 'error'
	last_error: Dr3shLastError | null
	migration_notice_pending: boolean
	locked: boolean
	active_op_id: string | null
	updated_at: string
}

const isDownloading = ref(false)
const isCancelling = ref(false)
const currentServerId = ref<string | null>(null)
const currentOpId = ref<string | null>(null)
const lastOperationError = ref<Dr3shLastError | null>(null)
const serverStatesMap = ref<Record<string, Dr3shServerStateEntry>>({})
export const installedVersionsMap = ref<Record<string, string>>({})
export const deletingServerIds = ref<Record<string, boolean>>({})
export const preloadStatusesMap = ref<Record<string, PreloadStatusDto>>({})

export function markServerDeleting(serverId: string, active: boolean) {
	if (!serverId) return
	const next = { ...deletingServerIds.value }
	if (active) {
		next[serverId] = true
	} else {
		delete next[serverId]
	}
	deletingServerIds.value = next
}

function formatEtaUi(secs?: number | null): string {
	if (typeof secs !== 'number' || !Number.isFinite(secs) || secs <= 0) return ''
	const rounded = Math.ceil(secs)
	if (rounded < 60) return `${rounded}s`
	const mins = Math.floor(rounded / 60)
	const remSecs = rounded % 60
	if (mins < 60) {
		return remSecs > 0 ? `${mins}m ${remSecs}s` : `${mins}m`
	}
	const hrs = Math.floor(mins / 60)
	const remMins = mins % 60
	return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`
}

function resolveStageMeta(
	stage: string | undefined,
	phase: DownloadProgress['phase'],
): { stageLabel: string; stepIndex: number } {
	switch (stage || phase) {
		case 'preflight':
		case 'base':
		case 'preparing':
			return { stageLabel: 'Preparando', stepIndex: 1 }
		case 'download':
		case 'downloading':
			return { stageLabel: 'Descargando', stepIndex: 1 }
		case 'verify':
		case 'verifying':
			return { stageLabel: 'Verificando', stepIndex: 2 }
		case 'extract':
		case 'extracting':
			return { stageLabel: 'Descomprimiendo', stepIndex: 3 }
		case 'apply':
		case 'applying':
		case 'finishing':
			return { stageLabel: 'Instalando', stepIndex: 4 }
		default:
			return { stageLabel: 'Descargando', stepIndex: 1 }
	}
}

const downloadProgress = ref<DownloadProgress>({
	phase: 'idle',
	percent: 0,
	phaseText: '',
	stageLabel: '',
	stepIndex: 1,
	downloadedBytes: 0,
	totalBytes: 0,
	downloadedFormatted: '',
	totalFormatted: '',
	speedFormatted: '',
	etaSeconds: null,
	etaFormatted: '',
	filesDone: null,
	filesTotal: null,
	attempt: 0,
})

function formatBytesUi(bytes: number): string {
	if (!bytes || bytes <= 0) return '0 MB'
	const gb = 1024 * 1024 * 1024
	const mb = 1024 * 1024
	if (bytes >= gb) return `${(bytes / gb).toFixed(2)} GB`
	if (bytes >= mb) return `${(bytes / mb).toFixed(1)} MB`
	return `${Math.round(bytes / 1024)} KB`
}

function syncMapsFromState(states: Record<string, Dr3shServerStateEntry>) {
	serverStatesMap.value = states
	const nextVersions: Record<string, string> = {}
	for (const [sid, entry] of Object.entries(states)) {
		if (entry && entry.installed_version) {
			nextVersions[sid] = entry.installed_version
		}
	}
	installedVersionsMap.value = nextVersions
}

let stateInitialized = false
let globalStateUnlisten: UnlistenFn | null = null

export async function initDr3shBackendState(): Promise<Record<string, Dr3shServerStateEntry>> {
	if (!stateInitialized) {
		stateInitialized = true
		try {
			const legacyEntries: Record<
				string,
				{
					installed_version?: string | null
					installed_folder?: string | null
					installed_instance_id?: string | null
				}
			> = {}
			const keysToRemove: string[] = []
			for (let i = 0; i < localStorage.length; i++) {
				const key = localStorage.key(i)
				if (!key) continue
				if (key.startsWith('dr3sh.installed_version.')) {
					const sid = key.slice('dr3sh.installed_version.'.length)
					legacyEntries[sid] = legacyEntries[sid] || {}
					legacyEntries[sid].installed_version = localStorage.getItem(key)
					keysToRemove.push(key)
				} else if (key.startsWith('dr3sh.installed_folder.')) {
					const sid = key.slice('dr3sh.installed_folder.'.length)
					legacyEntries[sid] = legacyEntries[sid] || {}
					legacyEntries[sid].installed_folder = localStorage.getItem(key)
					keysToRemove.push(key)
				} else if (key.startsWith('dr3sh.installed_instance_id.')) {
					const sid = key.slice('dr3sh.installed_instance_id.'.length)
					legacyEntries[sid] = legacyEntries[sid] || {}
					legacyEntries[sid].installed_instance_id = localStorage.getItem(key)
					keysToRemove.push(key)
				}
			}

			if (Object.keys(legacyEntries).length > 0) {
				const migrated = await invoke<Record<string, Dr3shServerStateEntry>>(
					'dr3sh_migrate_local_state',
					{ entries: legacyEntries },
				)
				for (const k of keysToRemove) {
					localStorage.removeItem(k)
				}
				syncMapsFromState(migrated)
			} else {
				const current = await invoke<Record<string, Dr3shServerStateEntry>>('dr3sh_get_state')
				syncMapsFromState(current)
			}
		} catch (e) {
			console.warn('Failed to initialize dr3sh backend state:', e)
		}

		if (!globalStateUnlisten) {
			listen<Dr3shServerStateEntry>('dr3sh://state', (ev) => {
				const entry = ev.payload
				if (!entry || !entry.server_id) return
				serverStatesMap.value = {
					...serverStatesMap.value,
					[entry.server_id]: entry,
				}
				if (entry.installed_version) {
					installedVersionsMap.value = {
						...installedVersionsMap.value,
						[entry.server_id]: entry.installed_version,
					}
				} else {
					const next = { ...installedVersionsMap.value }
					delete next[entry.server_id]
					installedVersionsMap.value = next
				}
				if (entry.last_error) {
					lastOperationError.value = entry.last_error
				}
			})
				.then((fn) => {
					globalStateUnlisten = fn
				})
				.catch(() => {})
		}
	} else {
		try {
			const current = await invoke<Record<string, Dr3shServerStateEntry>>('dr3sh_get_state')
			syncMapsFromState(current)
		} catch {}
	}
	return serverStatesMap.value
}

void initDr3shBackendState()

export function getServerBackendState(serverId: string): Dr3shServerStateEntry | null {
	if (!serverId) return null
	return serverStatesMap.value[serverId] || null
}

export function getInstalledVersion(serverId: string): string | null {
	if (!serverId) return null
	return (
		serverStatesMap.value[serverId]?.installed_version ||
		installedVersionsMap.value[serverId] ||
		null
	)
}

export function getInstalledFolder(serverId: string): string | null {
	if (!serverId) return null
	return serverStatesMap.value[serverId]?.instance_path || null
}

export function getInstalledInstanceId(serverId: string): string | null {
	if (!serverId) return null
	return serverStatesMap.value[serverId]?.instance_id || null
}

export function isServerReadyToPlay(serverId: string): boolean {
	if (!serverId) return false
	const entry = serverStatesMap.value[serverId]
	if (!entry) return false
	return entry.state === 'installed' && !entry.locked
}

export function findMatchingInstance(
	server: Dr3shServer | null | undefined,
	instancesList: any[],
): any | null {
	if (!server || !Array.isArray(instancesList) || instancesList.length === 0) return null
	if (deletingServerIds.value[server.id]) return null

	const stateEntry = serverStatesMap.value[server.id]
	const boundId = getInstalledInstanceId(server.id)
	if (boundId) {
		const byBoundId = instancesList.find(
			(inst: any) => inst.id === boundId || inst.path === boundId,
		)
		if (byBoundId) return byBoundId
	}

	if (
		stateEntry &&
		stateEntry.state === 'not_installed' &&
		!stateEntry.installed_version &&
		!stateEntry.instance_id
	) {
		return null
	}

	if (Array.isArray(server.aliases) && server.aliases.length > 0) {
		const exactAliases = new Set(
			server.aliases.map((a) => String(a || '').trim().toLowerCase()).filter(Boolean),
		)
		const matchedByAlias = instancesList.find((inst: any) => {
			const instName = String(inst.name || '').trim().toLowerCase()
			const instPath = String(inst.path || '').trim().toLowerCase()
			return exactAliases.has(instName) || exactAliases.has(instPath)
		})
		if (matchedByAlias) {
			return matchedByAlias
		}
	}

	return null
}

export function hasServerOrRuntimeUpdate(
	server: Dr3shServer | null | undefined,
	latestVersion: Dr3shVersion | null | undefined,
	matchingInstance: any | null | undefined,
): boolean {
	const _map = installedVersionsMap.value
	if (!server || !matchingInstance) return false
	const installedVer = getInstalledVersion(server.id)
	if (!installedVer) return false

	const cleanInstalled = installedVer.replace(/^v/i, '').trim()
	const cleanLatest = (latestVersion?.version || '').replace(/^v/i, '').trim()
	if (cleanLatest && cleanInstalled !== cleanLatest) {
		return true
	}

	const desiredGameVersion = (latestVersion?.minecraft_version || server.minecraft_version || '').trim()
	if (desiredGameVersion && String(matchingInstance.game_version || '').trim() !== desiredGameVersion) {
		return true
	}

	const desiredLoader = (latestVersion?.mod_loader || server.mod_loader || '').trim().toLowerCase()
	if (desiredLoader && String(matchingInstance.loader || '').trim().toLowerCase() !== desiredLoader) {
		return true
	}

	const desiredLoaderVersion = (latestVersion?.mod_loader_version || server.mod_loader_version || '').trim()
	if (
		desiredLoaderVersion &&
		!['latest', 'stable'].includes(desiredLoaderVersion.toLowerCase()) &&
		String(matchingInstance.loader_version || '').trim() !== desiredLoaderVersion
	) {
		return true
	}

	return false
}

export function setInstalledVersion(
	serverId: string,
	version: string,
	folder?: string,
	instanceId?: string,
) {
	installedVersionsMap.value = {
		...installedVersionsMap.value,
		[serverId]: version,
	}
	const prev = serverStatesMap.value[serverId]
	serverStatesMap.value = {
		...serverStatesMap.value,
		[serverId]: {
			server_id: serverId,
			instance_id: instanceId ?? prev?.instance_id ?? null,
			instance_path: folder ?? prev?.instance_path ?? null,
			installed_version: version,
			state: 'installed',
			last_error: null,
			migration_notice_pending: prev?.migration_notice_pending ?? false,
			locked: false,
			active_op_id: null,
			updated_at: new Date().toISOString(),
		},
	}
	void invoke('dr3sh_migrate_local_state', {
		entries: {
			[serverId]: {
				installed_version: version,
				installed_folder: folder ?? prev?.instance_path ?? null,
				installed_instance_id: instanceId ?? prev?.instance_id ?? null,
			},
		},
	}).catch(() => {})
}

export function removeInstalledVersion(serverId: string) {
	const next = { ...installedVersionsMap.value }
	delete next[serverId]
	installedVersionsMap.value = next

	const nextStates = { ...serverStatesMap.value }
	delete nextStates[serverId]
	serverStatesMap.value = nextStates
}

const EMPTY_PRELOAD_STATUS: PreloadStatusDto = {
	preloaded: false,
	version: null,
	release_date: null,
	locked_mods_count: 0,
}

export function clearPreloadStatus(serverId: string) {
	if (!serverId) return
	const next = { ...preloadStatusesMap.value }
	delete next[serverId]
	preloadStatusesMap.value = next
}

export async function refreshPreloadStatus(serverId?: string): Promise<PreloadStatusDto> {
	if (!serverId) return EMPTY_PRELOAD_STATUS
	try {
		const res = await invoke<PreloadStatusDto>('dr3sh_get_preload_state', { serverId })
		const normalized: PreloadStatusDto = {
			preloaded: Boolean(res?.preloaded),
			version: res?.version ?? null,
			release_date: res?.release_date ?? null,
			locked_mods_count: Number(res?.locked_mods_count ?? 0),
		}
		preloadStatusesMap.value = {
			...preloadStatusesMap.value,
			[serverId]: normalized,
		}
		return normalized
	} catch {
		preloadStatusesMap.value = {
			...preloadStatusesMap.value,
			[serverId]: EMPTY_PRELOAD_STATUS,
		}
		return EMPTY_PRELOAD_STATUS
	}
}

export async function refreshAllPreloadStatuses(serversList: Dr3shServer[]): Promise<void> {
	if (!Array.isArray(serversList) || serversList.length === 0) return
	await Promise.all(serversList.map((srv) => refreshPreloadStatus(srv.id)))
}

export async function lockPreloadedModpack(params: {
	server: Dr3shServer
	version: Dr3shVersion
	done?: Dr3shDonePayload | null
}): Promise<PreloadStatusDto> {
	const { server, version, done } = params
	const resolvedInstanceId =
		done?.instanceId || done?.instance_id || getInstalledInstanceId(server.id) || ''
	let resolvedInstanceDir =
		done?.instancePath || done?.instance_path || getInstalledFolder(server.id) || ''
	if (!resolvedInstanceDir && resolvedInstanceId) {
		resolvedInstanceDir = (await get_full_path(resolvedInstanceId).catch(() => '')) || ''
	}

	const status = await invoke<PreloadStatusDto>('dr3sh_lock_preload', {
		serverId: server.id,
		instanceId: resolvedInstanceId,
		instanceDir: resolvedInstanceDir,
		version: version.version || '1.0.0',
		releaseDate: server.release_date || null,
	})

	removeInstalledVersion(server.id)
	await initDr3shBackendState()
	preloadStatusesMap.value = {
		...preloadStatusesMap.value,
		[server.id]: {
			preloaded: Boolean(status?.preloaded),
			version: status?.version ?? version.version ?? null,
			release_date: status?.release_date ?? server.release_date ?? null,
			locked_mods_count: Number(status?.locked_mods_count ?? 0),
		},
	}
	return preloadStatusesMap.value[server.id]
}

const activatingPreloadPromises = new Map<string, Promise<boolean>>()

export async function activatePreloadForServer(
	srv: Dr3shServer,
	ver: Dr3shVersion,
	bypassGate: boolean,
): Promise<boolean> {
	const existing = activatingPreloadPromises.get(srv.id)
	if (existing) return existing

	const task = (async () => {
		try {
			await invoke('dr3sh_activate_preload', {
				serverId: srv.id,
				versionRef: {
					id: ver.id,
					version: ver.version,
					download_url: ver.link,
					manifest_url: ver.manifest,
					game_version: ver.minecraft_version || srv.minecraft_version,
					loader: ver.mod_loader || srv.mod_loader,
					loader_version: ver.mod_loader_version || srv.mod_loader_version,
					sha256: ver.sha256,
					size_mb: ver.size_mb,
					server_name: srv.title,
					icon_url: srv.logo_square || srv.logo || srv.image || null,
					patch: ver.patch || null,
				},
				expectedReleaseDate: srv.release_date || null,
				bypassGate,
			})
			await initDr3shBackendState()
			await refreshPreloadStatus(srv.id)
			return true
		} catch (e: any) {
			console.warn('Auto-activate preload failed:', e)
			return false
		} finally {
			activatingPreloadPromises.delete(srv.id)
		}
	})()

	activatingPreloadPromises.set(srv.id, task)
	return task
}

export function resolveUnifiedModpackAction(params: {
	server: Dr3shServer | null | undefined
	isDeveloper: boolean
	maintenanceMode: boolean
	nowMs: number
	isInstalled: boolean
	isRunning: boolean
	needsRepair: boolean
	hasUpdate: boolean
	preloadStatus?: PreloadStatusDto | null
	forceMaintenance?: boolean
	forceButtonAction?: 'auto' | UnifiedModpackAction
}): UnifiedModpackAction {
	const {
		server,
		isDeveloper,
		maintenanceMode,
		nowMs,
		isInstalled,
		isRunning,
		needsRepair,
		hasUpdate,
		preloadStatus,
		forceMaintenance = false,
		forceButtonAction = 'auto',
	} = params

	if (isDeveloper && forceButtonAction !== 'auto') {
		return forceButtonAction
	}
	if ((maintenanceMode && !isDeveloper) || (isDeveloper && forceMaintenance)) {
		return 'maintenance'
	}
	if (!server) return 'download'
	if (server.disabled && !isDeveloper) {
		return 'disabled'
	}

	if (server.release_date && !isDeveloper) {
		const targetMs = parseReleaseDateMs(server.release_date)
		if (!isNaN(targetMs) && targetMs > nowMs) {
			if (preloadStatus?.preloaded || isInstalled) {
				return 'preloaded'
			}
			const preloadHours = Number(server.preload_hours_before || 0)
			if (preloadHours > 0) {
				const windowStart = targetMs - preloadHours * 3600_000
				if (nowMs >= windowStart) {
					return 'preload'
				}
			}
			return 'countdown'
		}
	}

	if (isRunning) return 'running'
	if (preloadStatus?.preloaded && !isInstalled) return 'play'
	if (needsRepair && isInstalled) return 'repair'
	if (!isInstalled) return 'download'
	if (hasUpdate) return 'update'
	return 'play'
}

export async function cancelActiveDownload(opId?: string | null) {
	isCancelling.value = true
	if (isDownloading.value) {
		downloadProgress.value = {
			...downloadProgress.value,
			phaseText: 'Cancelando operación...',
		}
	}
	try {
		await invoke('dr3sh_cancel', { opId: opId || currentOpId.value || '*' })
	} catch (e) {
		console.warn('Error cancelling operation:', e)
	}
}

export async function getDiagnosticsText(opId?: string | null, serverId?: string | null): Promise<string> {
	return await invoke<string>('dr3sh_get_diagnostics', {
		opId: opId || currentOpId.value || null,
		serverId: serverId || currentServerId.value || null,
	})
}

export async function openLogsFolder(): Promise<void> {
	await invoke('dr3sh_open_logs_folder')
}

export async function acknowledgeMigrationNotice(serverId: string): Promise<void> {
	await invoke('dr3sh_ack_migration_notice', { serverId })
}

let isReconcilingOrphans = false

export async function reconcileOrphanedInstalledInstances(
	serversList: Dr3shServer[],
	instancesList: any[],
): Promise<boolean> {
	if (isReconcilingOrphans || isDownloading.value) return false
	isReconcilingOrphans = true
	let changed = false
	try {
		await initDr3shBackendState()
		for (const server of serversList) {
			if (deletingServerIds.value[server.id]) continue
			const stEntry = serverStatesMap.value[server.id]
			if (stEntry && stEntry.state === 'not_installed' && !stEntry.installed_version) continue

			if (!getInstalledVersion(server.id) && Array.isArray(server.aliases) && server.aliases.length > 0) {
				const exactAliases = new Set(
					server.aliases.map((a) => String(a || '').trim().toLowerCase()).filter(Boolean),
				)
				const legacyInst = instancesList.find((inst: any) => {
					const instName = String(inst.name || '').trim().toLowerCase()
					const instPath = String(inst.path || '').trim().toLowerCase()
					return exactAliases.has(instName) || exactAliases.has(instPath)
				})
				if (legacyInst) {
					const matchedId = legacyInst.path || legacyInst.id
					if (matchedId) {
						setInstalledVersion(
							server.id,
							server.version || '1.0.0',
							undefined,
							matchedId,
						)
						changed = true
					}
				}
			}

			const installedVer = getInstalledVersion(server.id)
			const savedFolder = getInstalledFolder(server.id)
			if (!installedVer || !savedFolder) continue

			const existingMatch = findMatchingInstance(server, instancesList)
			if (existingMatch) continue

			const hasMods = await invoke<boolean>('dr3sh_has_extracted_mods', {
				folder: savedFolder,
			}).catch(() => false)
			if (!hasMods) continue

			const gameVersion = server.minecraft_version || '1.21.1'
			const rawLoader = (server.mod_loader || 'fabric').toLowerCase()
			const modloader = (['fabric', 'forge', 'neoforge', 'quilt'].includes(rawLoader)
				? rawLoader
				: 'fabric') as any
			const loaderVersion = server.mod_loader_version || null

			let snap: any = null
			try {
				snap = await install_create_instance({
					name: server.title,
					gameVersion,
					loader: modloader,
					loaderVersion,
					iconPath: null,
				})
			} catch {
				snap = await install_create_instance({
					name: server.title,
					gameVersion,
					loader: modloader,
					loaderVersion: null,
					iconPath: null,
				}).catch(() => null)
			}

			const newInstId = snap?.instance_id || snap?.id || null
			if (newInstId) {
				await invoke('dr3sh_wait_for_instance_ready', { instanceId: newInstId }).catch(() => {})
				const instDir = await get_full_path(newInstId).catch(() => null)
				if (instDir) {
					await invoke('dr3sh_link_existing_instance', {
						instanceId: newInstId,
						instanceDir: instDir,
						existingFolder: savedFolder,
					}).catch(() => {})
				}
				setInstalledVersion(server.id, installedVer, savedFolder, newInstId)
				changed = true
			}
		}
	} catch (e) {
		console.warn('Error reconciling orphaned installed instances:', e)
	} finally {
		isReconcilingOrphans = false
	}
	return changed
}

export function useDr3shDownloader() {
	async function runBackendOperation(options: {
		mode: 'install' | 'repair'
		server: Dr3shServer
		version: Dr3shVersion
		customFolder?: string | null
		bypassGate?: boolean
		onSuccess?: (done: Dr3shDonePayload) => void | Promise<void>
		onError?: (err: any) => void
	}) {
		const { mode, server, version, customFolder, bypassGate, onSuccess, onError } = options

		if (isDownloading.value) {
			return
		}

		isDownloading.value = true
		isCancelling.value = false
		currentServerId.value = server.id
		lastOperationError.value = null

		const estTotalBytes = Math.round((version.size_mb || 220) * 1024 * 1024)
		let prevPhase = 'preparing'
		let phaseStartedAt = Date.now()
		let lastSpeedUiAt = 0
		let displayedSpeed = ''
		let displayedEta = ''

		downloadProgress.value = {
			phase: 'preparing',
			percent: 1,
			phaseText:
				mode === 'repair'
					? `Verificando archivos de ${server.title}...`
					: `Preparando ${server.title}...`,
			stageLabel: 'Preparando',
			stepIndex: 1,
			downloadedBytes: 0,
			totalBytes: estTotalBytes,
			downloadedFormatted: '0 MB',
			totalFormatted: formatBytesUi(estTotalBytes),
			speedFormatted: '',
			etaSeconds: null,
			etaFormatted: '',
			filesDone: null,
			filesTotal: null,
			attempt: 0,
		}

		let unlistenProgress: UnlistenFn | null = null
		let unlistenDone: UnlistenFn | null = null

		try {
			const rawIcon = server.logo_square || server.logo || server.image || ''
			const resolvedIcon = rawIcon ? resolveImageUrl(rawIcon) : null
			const versionRefPayload = {
				id: version.version || '1.0.0',
				name: version.version || server.title,
				serverName: server.title,
				gameVersion: version.minecraft_version || server.minecraft_version || '1.21.1',
				loader: (version.mod_loader || server.mod_loader || 'fabric').toLowerCase(),
				loaderVersion: version.mod_loader_version || server.mod_loader_version || null,
				downloadUrl: version.link || null,
				manifestUrl: version.manifest ? resolveImageUrl(version.manifest) : null,
				patch: version.patch || null,
				sha256: version.sha256 || null,
				sizeMb: version.size_mb || null,
				iconUrl: resolvedIcon && resolvedIcon.startsWith('http') ? resolvedIcon : null,
				bypassGate: Boolean(bypassGate),
			}

			const donePromise = new Promise<any>((resolve, reject) => {
				listen<any>('dr3sh://done', (ev) => {
					const payload = ev.payload
					if (!payload || payload.serverId !== server.id) return
					if (currentOpId.value && payload.opId !== currentOpId.value) return
					if (payload.ok) {
						resolve(payload)
					} else {
						const errPayload: Dr3shLastError = payload.error || {
							code: 'E_UNKNOWN',
							op_id: payload.opId || 'unknown',
							message: 'Error inesperado durante la instalación.',
							details: '',
						}
						lastOperationError.value = errPayload
						const errObj = Object.assign(new Error(errPayload.message), errPayload)
						reject(errObj)
					}
				})
					.then((fn) => {
						unlistenDone = fn
					})
					.catch(reject)
			})

			unlistenProgress = await listen<any>('dr3sh://progress', (ev) => {
				const p = ev.payload
				const pServerId = p?.serverId ?? p?.server_id
				const pOpId = p?.opId ?? p?.op_id
				if (!p || pServerId !== server.id) return
				if (currentOpId.value && pOpId && pOpId !== currentOpId.value) return

				const stageMap: Record<string, DownloadProgress['phase']> = {
					preflight: 'preparing',
					base: 'preparing',
					download: 'downloading',
					verify: 'verifying',
					extract: 'extracting',
					apply: 'applying',
				}
				const mappedPhase = stageMap[p.stage] || p.phase || 'downloading'
				const { stageLabel: baseStageLabel, stepIndex } = resolveStageMeta(p.stage, mappedPhase)
				const retryAttempt = p.retry?.attempt ?? p.attempt ?? 0
				const stageLabel = isCancelling.value
					? 'Cancelando'
					: mappedPhase === 'downloading' && retryAttempt > 0
						? 'Reconectando'
						: baseStageLabel
				const dlBytes =
					typeof p.downloadedBytes === 'number'
						? p.downloadedBytes
						: typeof p.bytes_done === 'number'
							? p.bytes_done
							: 0
				const rawTotalBytes =
					typeof p.totalBytes === 'number' && p.totalBytes > 0
						? p.totalBytes
						: typeof p.bytes_total === 'number' && p.bytes_total > 0
							? p.bytes_total
							: 0
				const totBytes =
					rawTotalBytes > 0
						? rawTotalBytes
						: mappedPhase === 'preparing' || mappedPhase === 'downloading'
							? estTotalBytes
							: 0
				const spdBps =
					typeof p.speedBps === 'number'
						? p.speedBps
						: typeof p.speed_bps === 'number'
							? p.speed_bps
							: 0
				const rawEta =
					typeof p.etaSeconds === 'number'
						? p.etaSeconds
						: typeof p.eta_seconds === 'number'
							? p.eta_seconds
							: typeof p.eta_s === 'number'
								? p.eta_s
								: null
				const filesDone =
					typeof p.filesDone === 'number'
						? p.filesDone
						: typeof p.files_done === 'number'
							? p.files_done
							: null
				const filesTotal =
					typeof p.filesTotal === 'number'
						? p.filesTotal
						: typeof p.files_total === 'number'
							? p.files_total
							: null
				const nextPercent =
					typeof p.percent === 'number' && Number.isFinite(p.percent)
						? Math.max(
								downloadProgress.value.percent,
								Math.min(100, Math.round(p.percent)),
							)
						: downloadProgress.value.percent
				const statusText = isCancelling.value
					? 'Cancelando operación...'
					: p.stageText || p.phaseText || p.status_text || downloadProgress.value.phaseText

				const nowMs = Date.now()
				if (mappedPhase !== prevPhase) {
					prevPhase = mappedPhase
					phaseStartedAt = nowMs
					lastSpeedUiAt = 0
					displayedSpeed = ''
					displayedEta = ''
				}

				if (retryAttempt > 0 || isCancelling.value) {
					displayedSpeed = ''
					displayedEta = ''
				} else if (mappedPhase === 'downloading' || mappedPhase === 'extracting') {
					const rawSpeedFmt =
						p.speedFormatted || (spdBps > 0 ? `${formatBytesUi(spdBps)}/s` : '')
					const rawEtaFmt = formatEtaUi(rawEta)
					const shouldSample =
						(displayedSpeed === '' && spdBps > 0 && nowMs - phaseStartedAt >= 800) ||
						nowMs - lastSpeedUiAt >= 4000
					if (shouldSample) {
						displayedSpeed = rawSpeedFmt
						displayedEta = rawEtaFmt
						lastSpeedUiAt = nowMs
					}
				} else {
					displayedSpeed = ''
					displayedEta = ''
				}

				downloadProgress.value = {
					phase: mappedPhase,
					percent: nextPercent,
					phaseText: statusText,
					stageLabel,
					stepIndex,
					downloadedBytes: dlBytes,
					totalBytes: totBytes,
					downloadedFormatted: totBytes > 0 ? p.downloadedFormatted || formatBytesUi(dlBytes) : '',
					totalFormatted: totBytes > 0 ? p.totalFormatted || formatBytesUi(totBytes) : '',
					speedFormatted: displayedSpeed,
					etaSeconds: rawEta,
					etaFormatted: displayedEta,
					filesDone,
					filesTotal,
					attempt: retryAttempt,
				}
			})

			const opId =
				mode === 'repair'
					? await invoke<string>('dr3sh_repair', {
							serverId: server.id,
							versionRef: versionRefPayload,
						})
					: await invoke<string>('dr3sh_install_or_update', {
							serverId: server.id,
							versionRef: versionRefPayload,
							customDir: customFolder?.trim() || null,
						})

			currentOpId.value = opId

			const doneResult = await donePromise

			downloadProgress.value = {
				...downloadProgress.value,
				phase: 'finishing',
				percent: 100,
				phaseText: '¡Instalación completada!',
				stageLabel: 'Completado',
				stepIndex: 4,
				speedFormatted: '',
				etaSeconds: null,
				etaFormatted: '',
			}

			await initDr3shBackendState()

			if (doneResult?.version) {
				installedVersionsMap.value = {
					...installedVersionsMap.value,
					[server.id]: doneResult.version,
				}
			}

			const normalizedDone: Dr3shDonePayload = {
				...(doneResult || {}),
				opId: doneResult?.opId || opId,
				serverId: doneResult?.serverId || server.id,
				ok: Boolean(doneResult?.ok ?? true),
				instanceId:
					doneResult?.instanceId ??
					doneResult?.instance_id ??
					getInstalledInstanceId(server.id),
				instancePath:
					doneResult?.instancePath ??
					doneResult?.instance_path ??
					getInstalledFolder(server.id),
				instance_id:
					doneResult?.instanceId ??
					doneResult?.instance_id ??
					getInstalledInstanceId(server.id),
				instance_path:
					doneResult?.instancePath ??
					doneResult?.instance_path ??
					getInstalledFolder(server.id),
			}

			if (onSuccess) await onSuccess(normalizedDone)
		} catch (err: any) {
			if (onError) onError(err)
			throw err
		} finally {
			if (unlistenProgress) unlistenProgress()
			if (unlistenDone) unlistenDone()
			isDownloading.value = false
			isCancelling.value = false
			currentServerId.value = null
			currentOpId.value = null
			setTimeout(() => {
				if (!isDownloading.value) {
					downloadProgress.value.phase = 'idle'
				}
			}, 2500)
		}
	}

	async function downloadAndInstallModpack(options: {
		server: Dr3shServer
		version: Dr3shVersion
		matchingInstanceId?: string | null
		customFolder?: string | null
		bypassGate?: boolean
		onSuccess?: (done: Dr3shDonePayload) => void | Promise<void>
		onError?: (err: any) => void
	}) {
		return await runBackendOperation({
			mode: 'install',
			...options,
		})
	}

	async function repairModpack(options: {
		server: Dr3shServer
		version: Dr3shVersion
		onSuccess?: (done: Dr3shDonePayload) => void | Promise<void>
		onError?: (err: any) => void
	}) {
		return await runBackendOperation({
			mode: 'repair',
			...options,
		})
	}

	return {
		isDownloading,
		isCancelling,
		currentServerId,
		currentOpId,
		lastOperationError,
		serverStatesMap,
		downloadProgress,
		installedVersionsMap,
		getServerBackendState,
		getInstalledVersion,
		getInstalledFolder,
		getInstalledInstanceId,
		isServerReadyToPlay,
		findMatchingInstance,
		setInstalledVersion,
		removeInstalledVersion,
		cancelActiveDownload,
		getDiagnosticsText,
		openLogsFolder,
		acknowledgeMigrationNotice,
		downloadAndInstallModpack,
		repairModpack,
	}
}
