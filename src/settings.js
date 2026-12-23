// The plugin's settings, as set with `omp plugin config set omp-rpc <name> <value>`.
const PLUGIN = 'omp-rpc';

export async function readSettings(cwd) {
  let saved = {};
  try {
    const { getPluginSettings } = await import('@oh-my-pi/pi-coding-agent/extensibility/plugins/loader');
    saved = await getPluginSettings(PLUGIN, cwd);
  } catch {}
  return {
    clientId: String(process.env.OMP_RPC_CLIENT_ID || saved.client_id || '').trim(),
    tokenCount: saved.token_count ?? 'session',
    showCustomModels: saved.show_custom_models === true,
  };
}

export const isClientId = (text) => /^\d{17,20}$/.test(text);
