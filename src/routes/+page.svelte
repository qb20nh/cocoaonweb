<script>
	import WineRunner from '$lib/WineRunner.svelte';
	import * as configObj from '/config_terminal';
</script>

<WineRunner configObj={configObj} cacheId="blocks_wine_runner" />
