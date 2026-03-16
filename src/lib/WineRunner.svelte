<script>
	import { get } from 'svelte/store';
	import { onMount } from 'svelte';
	import '$lib/global.css';
	import { networkData, networkInterface, startLogin, updateButtonData } from '$lib/network.js';
	import { tryPlausible } from '$lib/plausible.js';

	export let configObj;
	export let cacheId;

	const PROTOCOL_START = '__WEBVM_JSON_START__';
	const PROTOCOL_END = '__WEBVM_JSON_END__';
	const UI_STATE_KEY = 'wine_runner_ui';
	const MAX_OUTPUT_BUFFER = 20000;
	const CHUNK_SIZE = 48 * 1024;
	const connectionState = networkData.connectionState;
	const exitNode = networkData.exitNode;

	let networkButton;
	let vmState = 'booting';
	let networkState = {
		connectionState: 'DISCONNECTED',
		currentIp: null,
		exitNode: false
	};
	let uploads = [];
	let launcherApps = [];
	let lastError = null;
	let isBusy = false;
	let busyLabel = 'Working';
	let displayEl;
	let filePicker;
	let urlValue = '';
	let cx = null;
	let blockCache = null;
	let dataDevice = null;
	let cxReadFunc = null;
	let outputBuffer = '';
	let shellReadyResolver;
	let shellReadyRejecter;
	let shellReady = new Promise((resolve, reject) => {
		shellReadyResolver = resolve;
		shellReadyRejecter = reject;
	});
	let commandChain = Promise.resolve();
	let pendingCommand = null;
	let decoder = new TextDecoder();

	$: networkState = {
		connectionState: $connectionState,
		currentIp: networkData.currentIp,
		exitNode: $exitNode
	};

	$: networkButton = updateButtonData($connectionState, handleConnect);

	function loadUiState()
	{
		if(typeof localStorage === 'undefined')
			return;
		const raw = localStorage.getItem(UI_STATE_KEY);
		if(!raw)
			return;
		try
		{
			const parsed = JSON.parse(raw);
			if(Array.isArray(parsed.launcherApps))
				launcherApps = parsed.launcherApps;
		}
		catch
		{
			localStorage.removeItem(UI_STATE_KEY);
		}
	}

	function persistUiState()
	{
		if(typeof localStorage === 'undefined')
			return;
		localStorage.setItem(UI_STATE_KEY, JSON.stringify({
			launcherApps
		}));
	}

	function clearUiState()
	{
		if(typeof localStorage === 'undefined')
			return;
		localStorage.removeItem(UI_STATE_KEY);
	}

	function setError(message)
	{
		lastError = message;
		vmState = 'error';
	}

	function updateUpload(uploadId, patch)
	{
		uploads = uploads.map((upload) => upload.id === uploadId ? { ...upload, ...patch } : upload);
	}

	function shellQuote(value)
	{
		return `'${String(value).replace(/'/g, `'\\''`)}'`;
	}

	function sendInput(text)
	{
		if(cxReadFunc == null)
			throw new Error('VM console is not ready');
		for(let i = 0; i < text.length; i++)
			cxReadFunc(text.charCodeAt(i));
	}

	function bytesToBase64(bytes)
	{
		let binary = '';
		const step = 0x8000;
		for(let i = 0; i < bytes.length; i += step)
			binary += String.fromCharCode(...bytes.subarray(i, i + step));
		return btoa(binary);
	}

	async function stageFileContents(fileName, buffer)
	{
		if(dataDevice == null)
			throw new Error('Upload staging is not ready');

		const uploadId = crypto.randomUUID();
		const bytes = new Uint8Array(buffer);
		const chunkCount = Math.ceil(bytes.length / CHUNK_SIZE);
		for(let index = 0; index < chunkCount; index++)
		{
			const start = index * CHUNK_SIZE;
			const end = Math.min(start + CHUNK_SIZE, bytes.length);
			const chunkPath = `uploads.${uploadId}.${String(index).padStart(5, '0')}.b64`;
			await dataDevice.writeFile(chunkPath, bytesToBase64(bytes.subarray(start, end)));
		}
		await dataDevice.writeFile(`uploads.${uploadId}.manifest.json`, JSON.stringify({
			name: fileName,
			size: bytes.length,
			chunkCount
		}));
		return uploadId;
	}

	function handleProtocolMessage(message)
	{
		if(message.action === 'session-ready')
		{
			if(message.ok)
			{
				vmState = 'ready';
				shellReadyResolver();
				void refreshLauncher();
			}
			else
			{
				setError(message.message || 'Failed to start the Wine runner session');
				shellReadyRejecter(new Error(message.message || 'Session failed'));
			}
			return;
		}

		if(message.action === 'list-apps' && Array.isArray(message.apps))
		{
			launcherApps = message.apps;
			persistUiState();
		}

		if(pendingCommand)
		{
			const { resolve } = pendingCommand;
			pendingCommand = null;
			resolve(message);
		}
	}

	function processOutputBuffer()
	{
		outputBuffer = outputBuffer.replace(/\r/g, '');
		while(true)
		{
			const startIndex = outputBuffer.indexOf(PROTOCOL_START);
			if(startIndex === -1)
			{
				if(outputBuffer.length > MAX_OUTPUT_BUFFER)
					outputBuffer = outputBuffer.slice(-MAX_OUTPUT_BUFFER);
				return;
			}
			const endIndex = outputBuffer.indexOf(PROTOCOL_END, startIndex + PROTOCOL_START.length);
			if(endIndex === -1)
			{
				if(startIndex > 0)
					outputBuffer = outputBuffer.slice(startIndex);
				return;
			}
			const payload = outputBuffer.slice(startIndex + PROTOCOL_START.length, endIndex).trim();
			outputBuffer = outputBuffer.slice(endIndex + PROTOCOL_END.length);
			if(!payload)
				continue;
			try
			{
				handleProtocolMessage(JSON.parse(payload));
			}
			catch(error)
			{
				lastError = `Failed to parse VM response: ${error}`;
			}
		}
	}

	function writeData(buffer, vt)
	{
		if(vt !== 1)
			return;
		outputBuffer += decoder.decode(new Uint8Array(buffer), { stream: true });
		processOutputBuffer();
	}

	function setScreenSize()
	{
		if(!displayEl || !cx)
			return;
		let internalMult = 1.0;
		const displayWidth = displayEl.offsetWidth;
		const displayHeight = displayEl.offsetHeight;
		if(displayWidth === 0 || displayHeight === 0)
			return;
		const minWidth = 1024;
		const minHeight = 768;
		if(displayWidth < minWidth)
			internalMult = minWidth / displayWidth;
		if(displayHeight < minHeight)
			internalMult = Math.max(internalMult, minHeight / displayHeight);
		cx.setKmsCanvas(displayEl, Math.floor(displayWidth * internalMult), Math.floor(displayHeight * internalMult));
	}

	async function initCheerpX()
	{
		const CheerpX = await import('@leaningtech/cheerpx');
		let blockDevice;
		switch(configObj.diskImageType)
		{
			case 'cloud':
				blockDevice = await CheerpX.CloudDevice.create(configObj.diskImageUrl);
				break;
			case 'bytes':
				blockDevice = await CheerpX.HttpBytesDevice.create(configObj.diskImageUrl);
				break;
			case 'github':
				blockDevice = await CheerpX.GitHubDevice.create(configObj.diskImageUrl);
				break;
			default:
				throw new Error('Unrecognized disk image device type');
		}
		blockCache = await CheerpX.IDBDevice.create(cacheId);
		const overlayDevice = await CheerpX.OverlayDevice.create(blockDevice, blockCache);
		const webDevice = await CheerpX.WebDevice.create('');
		const documentsDevice = await CheerpX.WebDevice.create('documents');
		dataDevice = await CheerpX.DataDevice.create();
		cx = await CheerpX.Linux.create({
			mounts: [
				{ type: 'ext2', dev: overlayDevice, path: '/' },
				{ type: 'dir', dev: webDevice, path: '/web' },
				{ type: 'dir', dev: dataDevice, path: '/data' },
				{ type: 'devs', path: '/dev' },
				{ type: 'devpts', path: '/dev/pts' },
				{ type: 'proc', path: '/proc' },
				{ type: 'sys', path: '/sys' },
				{ type: 'dir', dev: documentsDevice, path: '/home/user/documents' }
			],
			networkInterface
		});
		cxReadFunc = cx.setCustomConsole(writeData, 120, 40);
		setScreenSize();
		window.addEventListener('resize', setScreenSize);
		cx.setActivateConsole(() => {});
		cx.run(configObj.cmd, configObj.args, configObj.opts).catch((error) => {
			setError(error.toString());
			if(pendingCommand)
			{
				pendingCommand.reject(error);
				pendingCommand = null;
			}
			shellReadyRejecter(error);
		});
	}

	async function runVmCommand(args, label = 'Working')
	{
		await shellReady;
		isBusy = true;
		busyLabel = label;
		try
		{
			return await new Promise((resolve, reject) => {
				pendingCommand = { resolve, reject };
				sendInput(`/usr/local/bin/webvm-ctl ${args.map(shellQuote).join(' ')}\n`);
			});
		}
		finally
		{
			isBusy = false;
		}
	}

	function enqueueVmCommand(args, label)
	{
		const nextCommand = commandChain.catch(() => {}).then(() => runVmCommand(args, label));
		commandChain = nextCommand.catch(() => {});
		return nextCommand;
	}

	async function refreshLauncher()
	{
		try
		{
			const result = await enqueueVmCommand(['list-apps'], 'Refreshing launcher');
			if(result.ok && Array.isArray(result.apps))
			{
				launcherApps = result.apps;
				persistUiState();
			}
			else if(!result.ok)
			{
				lastError = result.message || 'Failed to load installed applications';
			}
		}
		catch(error)
		{
			lastError = `Failed to refresh launcher: ${error}`;
		}
	}

	async function importStagedUpload(upload)
	{
		const result = await enqueueVmCommand(['import-upload', upload.id], `Importing ${upload.name}`);
		if(!result.ok)
			throw new Error(result.message || `Failed to import ${upload.name}`);
		updateUpload(upload.id, {
			status: 'ready',
			guestPath: result.path,
			sha256: result.sha256,
			message: result.message
		});
	}

	async function prepareUpload(name, buffer, source)
	{
		const id = await stageFileContents(name, buffer);
		uploads = [
			{
				id,
				name,
				source,
				status: 'staged',
				guestPath: null,
				message: 'Ready to import'
			},
			...uploads
		];
		await importStagedUpload({ id, name });
	}

	async function handleFileSelection(event)
	{
		const [file] = event.currentTarget.files || [];
		if(!file)
			return;
		lastError = null;
		try
		{
			await prepareUpload(file.name, await file.arrayBuffer(), 'upload');
			tryPlausible('WineRunner upload');
		}
		catch(error)
		{
			lastError = `Upload failed: ${error}`;
		}
		finally
		{
			event.currentTarget.value = '';
		}
	}

	function guessFileNameFromUrl(url)
	{
		try
		{
			const parsed = new URL(url);
			const name = parsed.pathname.split('/').pop();
			return name || 'download.exe';
		}
		catch
		{
			return 'download.exe';
		}
	}

	async function handleUrlImport()
	{
		const trimmed = urlValue.trim();
		if(!trimmed)
			return;
		lastError = null;
		try
		{
			const response = await fetch(trimmed);
			if(!response.ok)
				throw new Error(`HTTP ${response.status}`);
			const fileName = guessFileNameFromUrl(trimmed);
			await prepareUpload(fileName, await response.arrayBuffer(), 'url');
			urlValue = '';
			tryPlausible('WineRunner browser download');
			return;
		}
		catch(browserError)
		{
			if(get(connectionState) !== 'CONNECTED')
			{
				lastError = `Browser download failed: ${browserError}. Connect Tailscale to retry inside the guest.`;
				return;
			}
			try
			{
				isBusy = true;
				busyLabel = 'Downloading inside the guest';
				const result = await enqueueVmCommand(['download-url', trimmed], 'Downloading inside the guest');
				if(!result.ok)
					throw new Error(result.message || 'Guest download failed');
				uploads = [
					{
						id: crypto.randomUUID(),
						name: result.name,
						source: 'tailnet',
						status: 'ready',
						guestPath: result.path,
						message: result.message
					},
					...uploads
				];
				urlValue = '';
				tryPlausible('WineRunner guest download');
			}
			catch(error)
			{
				lastError = `Guest download failed: ${error}`;
			}
			finally
			{
				isBusy = false;
			}
		}
	}

	async function runUploadedFile(upload)
	{
		updateUpload(upload.id, { status: 'running', message: 'Launching with Wine' });
		try
		{
			const result = await enqueueVmCommand(['run-file', upload.guestPath], `Running ${upload.name}`);
			updateUpload(upload.id, {
				status: result.ok ? 'ready' : 'error',
				message: result.message
			});
			if(!result.ok)
				lastError = result.message;
		}
		catch(error)
		{
			updateUpload(upload.id, { status: 'error', message: error.toString() });
			lastError = `Failed to run ${upload.name}: ${error}`;
		}
	}

	async function installUploadedFile(upload)
	{
		updateUpload(upload.id, { status: 'installing', message: 'Waiting for the installer to exit' });
		try
		{
			const result = await enqueueVmCommand(['install-file', upload.guestPath], `Installing ${upload.name}`);
			updateUpload(upload.id, {
				status: result.ok ? 'installed' : 'error',
				message: result.message
			});
			if(result.ok && Array.isArray(result.apps))
			{
				launcherApps = result.apps;
				persistUiState();
			}
			else if(!result.ok)
			{
				lastError = result.message;
			}
		}
		catch(error)
		{
			updateUpload(upload.id, { status: 'error', message: error.toString() });
			lastError = `Install failed for ${upload.name}: ${error}`;
		}
	}

	async function launchInstalledApp(app)
	{
		lastError = null;
		try
		{
			const result = await enqueueVmCommand(['run-app', app.id], `Launching ${app.name}`);
			if(!result.ok)
				lastError = result.message || `Failed to launch ${app.name}`;
			else
				tryPlausible('WineRunner launch installed app');
		}
		catch(error)
		{
			lastError = `Failed to launch ${app.name}: ${error}`;
		}
	}

	async function handleConnect()
	{
		connectionState.set('DOWNLOADING');
		const popup = window.open('login.html', '_blank');
		cx.networkLogin();
		popup.location.href = await startLogin();
	}

	async function handleReset()
	{
		if(blockCache == null)
			return;
		if(!window.confirm('Delete the persisted overlay and reset the Wine runner?'))
			return;
		try
		{
			isBusy = true;
			busyLabel = 'Resetting persisted state';
			clearUiState();
			await blockCache.reset();
			location.reload();
		}
		catch(error)
		{
			lastError = `Reset failed: ${error}`;
			isBusy = false;
		}
	}

	onMount(() => {
		loadUiState();
		void initCheerpX().catch((error) => {
			setError(error.toString());
		});
		return () => {
			window.removeEventListener('resize', setScreenSize);
		};
	});
</script>

<main class="shell">
	<section class="control-panel">
		<div class="panel-header">
			<div>
				<p class="eyebrow">WebVM Wine Runner</p>
				<h1>Run 32-bit Windows apps in the browser</h1>
			</div>
			<div class="status-pill status-{vmState}">
				<span class="status-dot"></span>
				<span>{vmState === 'ready' ? 'Ready' : vmState === 'error' ? 'Error' : 'Booting'}</span>
			</div>
		</div>

		<div class="network-box">
			<div>
				<p class="label">Networking</p>
				<p class="value">{networkButton.buttonText}</p>
			</div>
			<div class="network-actions">
				{#if networkButton.clickUrl}
					<a class="action secondary" href={networkButton.clickUrl} target="_blank" rel="noreferrer">{networkButton.buttonText}</a>
				{:else}
					<button class="action secondary" on:click={networkButton.clickHandler} disabled={!networkButton.isClickable}>
						{networkState.connectionState === 'CONNECTED' ? 'Connected' : 'Connect'}
					</button>
				{/if}
				{#if networkState.connectionState === 'CONNECTED'}
					<button class="action subtle" on:click|preventDefault={refreshLauncher}>Refresh Apps</button>
				{/if}
			</div>
		</div>

		<div class="ingest-grid">
			<label class="upload-card" for="exe-upload">
				<input bind:this={filePicker} id="exe-upload" type="file" accept=".exe,.msi,.zip" on:change={handleFileSelection} />
				<p class="label">Upload</p>
				<p class="value">Choose a Windows installer or portable executable.</p>
			</label>

			<div class="url-card">
				<p class="label">Download URL</p>
				<div class="url-form">
					<input bind:value={urlValue} placeholder="https://example.com/app.exe" />
					<button class="action primary" on:click={handleUrlImport} disabled={!urlValue.trim()}>Fetch</button>
				</div>
				<p class="hint">Browser fetch is tried first. If that fails, a connected guest can retry through Tailscale.</p>
			</div>
		</div>

		<section class="uploads">
			<div class="section-heading">
				<h2>Imported Files</h2>
				<button class="action subtle" on:click={handleReset}>Reset</button>
			</div>
			{#if uploads.length === 0}
				<p class="empty">Imported executables will appear here with Run and Install actions.</p>
			{:else}
				<div class="upload-list">
					{#each uploads as upload}
						<article class="upload-item">
							<div>
								<p class="upload-name">{upload.name}</p>
								<p class="upload-meta">{upload.message}</p>
								{#if upload.guestPath}
									<p class="upload-path">{upload.guestPath}</p>
								{/if}
							</div>
							<div class="upload-actions">
								<button class="action secondary" on:click={() => runUploadedFile(upload)} disabled={!upload.guestPath || upload.status === 'installing'}>
									Run
								</button>
								<button class="action primary" on:click={() => installUploadedFile(upload)} disabled={!upload.guestPath || upload.status === 'installing'}>
									Install
								</button>
							</div>
						</article>
					{/each}
				</div>
			{/if}
		</section>
	</section>

	<section class="display-shell">
		<div class="display-frame">
			<canvas bind:this={displayEl} id="display"></canvas>
			{#if isBusy}
				<div class="busy-overlay">
					<div>
						<p class="label">In Progress</p>
						<p class="value">{busyLabel}</p>
					</div>
				</div>
			{/if}
		</div>

		<div class="launcher-bar">
			<div class="launcher-copy">
				<p class="label">Launcher</p>
				<p class="hint">Installed Wine applications persist through the IndexedDB overlay.</p>
			</div>
			<div class="launcher-items">
				{#if launcherApps.length === 0}
					<p class="empty">No installed app launchers yet.</p>
				{:else}
					{#each launcherApps as app}
						<button class="launcher-button" on:click={() => launchInstalledApp(app)}>{app.name}</button>
					{/each}
				{/if}
			</div>
		</div>

		{#if lastError}
			<p class="error-banner">{lastError}</p>
		{/if}
	</section>
</main>

<style>
	.shell {
		display: grid;
		grid-template-columns: minmax(20rem, 28rem) minmax(0, 1fr);
		gap: 1.25rem;
		height: 100vh;
		padding: 1.25rem;
		box-sizing: border-box;
		background:
			radial-gradient(circle at top left, rgba(210, 180, 140, 0.18), transparent 32%),
			radial-gradient(circle at top right, rgba(126, 154, 175, 0.2), transparent 28%),
			linear-gradient(160deg, #11151b 0%, #1a2230 55%, #12161f 100%);
		color: #f3efe7;
	}

	.control-panel,
	.display-shell {
		min-height: 0;
	}

	.control-panel {
		display: flex;
		flex-direction: column;
		gap: 1rem;
		padding: 1.25rem;
		border: 1px solid rgba(243, 239, 231, 0.08);
		border-radius: 1.5rem;
		background: rgba(14, 18, 25, 0.86);
		backdrop-filter: blur(20px);
		box-shadow: 0 30px 80px rgba(0, 0, 0, 0.4);
	}

	.panel-header,
	.network-box,
	.upload-item,
	.section-heading,
	.launcher-bar,
	.url-form {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
	}

	h1,
	h2,
	p {
		margin: 0;
	}

	h1 {
		font-size: clamp(1.8rem, 4vw, 2.75rem);
		line-height: 1;
		letter-spacing: -0.04em;
	}

	h2 {
		font-size: 1rem;
		font-weight: 600;
	}

	.eyebrow,
	.label {
		font-size: 0.72rem;
		text-transform: uppercase;
		letter-spacing: 0.16em;
		color: #c8b28a;
	}

	.value,
	.upload-name {
		font-size: 1rem;
		font-weight: 600;
		color: #fff7ea;
	}

	.hint,
	.empty,
	.upload-meta,
	.upload-path {
		color: rgba(243, 239, 231, 0.68);
		font-size: 0.9rem;
	}

	.upload-path {
		font-family: 'IBM Plex Mono', 'SFMono-Regular', monospace;
		font-size: 0.78rem;
		word-break: break-all;
	}

	.network-box,
	.upload-card,
	.url-card,
	.upload-item,
	.launcher-bar {
		padding: 1rem;
		border-radius: 1.1rem;
		border: 1px solid rgba(243, 239, 231, 0.08);
		background: rgba(255, 255, 255, 0.03);
	}

	.network-actions,
	.upload-actions,
	.launcher-items {
		display: flex;
		align-items: center;
		gap: 0.6rem;
		flex-wrap: wrap;
	}

	.ingest-grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 0.9rem;
	}

	.upload-card {
		display: flex;
		flex-direction: column;
		gap: 0.45rem;
		cursor: pointer;
	}

	.upload-card input {
		display: none;
	}

	.url-card {
		display: flex;
		flex-direction: column;
		gap: 0.8rem;
	}

	.url-form input {
		width: 100%;
		padding: 0.85rem 1rem;
		border-radius: 999px;
		border: 1px solid rgba(255, 255, 255, 0.14);
		background: rgba(15, 19, 26, 0.88);
		color: inherit;
		font: inherit;
	}

	.url-form input:focus {
		outline: 2px solid rgba(200, 178, 138, 0.6);
		outline-offset: 2px;
	}

	.action,
	.launcher-button {
		border: none;
		border-radius: 999px;
		padding: 0.72rem 1rem;
		font: inherit;
		font-weight: 600;
		cursor: pointer;
		transition: transform 140ms ease, opacity 140ms ease, background 140ms ease;
	}

	.action:hover:not(:disabled),
	.launcher-button:hover:not(:disabled) {
		transform: translateY(-1px);
	}

	.action:disabled,
	.launcher-button:disabled {
		cursor: default;
		opacity: 0.45;
	}

	.action.primary {
		background: linear-gradient(135deg, #f0bf79, #c98a4b);
		color: #1a1510;
	}

	.action.secondary {
		background: rgba(102, 133, 162, 0.18);
		color: #dce9f7;
	}

	.action.subtle,
	.launcher-button {
		background: rgba(255, 255, 255, 0.06);
		color: inherit;
	}

	.uploads {
		display: flex;
		flex-direction: column;
		gap: 0.8rem;
		min-height: 0;
	}

	.upload-list {
		display: flex;
		flex-direction: column;
		gap: 0.7rem;
		overflow: auto;
		padding-right: 0.25rem;
	}

	.display-shell {
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}

	.display-frame {
		position: relative;
		flex: 1;
		min-height: 0;
		border-radius: 1.6rem;
		overflow: hidden;
		border: 1px solid rgba(243, 239, 231, 0.08);
		background:
			linear-gradient(135deg, rgba(33, 43, 57, 0.95), rgba(8, 11, 17, 0.95)),
			linear-gradient(0deg, rgba(255, 255, 255, 0.02), rgba(255, 255, 255, 0.02));
		box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.05);
	}

	#display {
		width: 100%;
		height: 100%;
		display: block;
	}

	.busy-overlay {
		position: absolute;
		inset: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		background: rgba(10, 14, 19, 0.5);
		backdrop-filter: blur(6px);
	}

	.busy-overlay > div {
		padding: 1rem 1.2rem;
		border-radius: 1rem;
		background: rgba(16, 21, 29, 0.92);
		border: 1px solid rgba(255, 255, 255, 0.08);
	}

	.launcher-bar {
		align-items: flex-start;
	}

	.launcher-copy {
		min-width: 12rem;
	}

	.error-banner {
		padding: 0.95rem 1rem;
		border-radius: 1rem;
		background: rgba(143, 41, 41, 0.22);
		border: 1px solid rgba(226, 91, 91, 0.4);
		color: #ffd1d1;
	}

	.status-pill {
		display: inline-flex;
		align-items: center;
		gap: 0.55rem;
		padding: 0.55rem 0.85rem;
		border-radius: 999px;
		font-size: 0.85rem;
		font-weight: 600;
		background: rgba(255, 255, 255, 0.06);
	}

	.status-dot {
		width: 0.6rem;
		height: 0.6rem;
		border-radius: 50%;
		background: #d8a461;
		box-shadow: 0 0 0.8rem rgba(216, 164, 97, 0.55);
	}

	.status-ready .status-dot {
		background: #6ec48f;
		box-shadow: 0 0 0.8rem rgba(110, 196, 143, 0.55);
	}

	.status-error .status-dot {
		background: #e26666;
		box-shadow: 0 0 0.8rem rgba(226, 102, 102, 0.55);
	}

	@media (max-width: 1080px) {
		.shell {
			grid-template-columns: 1fr;
			height: auto;
			min-height: 100vh;
		}

		.ingest-grid {
			grid-template-columns: 1fr;
		}

		.display-frame {
			min-height: 60vh;
		}

		.launcher-bar {
			flex-direction: column;
		}
	}
</style>
