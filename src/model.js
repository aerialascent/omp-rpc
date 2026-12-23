// Turns omp's current model into a name that is safe to show in public.
let bundled = () => undefined;

// omp's own model list. Loading it by this name only works inside omp.
export async function loadModels() {
  try {
    const { getBundledModel } = await import('@oh-my-pi/pi-catalog/models');
    bundled = (provider, id) => {
      try {
        return getBundledModel(provider, id)?.name;
      } catch {
        return undefined;
      }
    };
  } catch {}
}

const tidy = (name) => name.replace(/^Claude (?=\D)/, '').replace(/ \(latest\)$/i, '');

// Anything omp does not ship with could carry a private name, so that needs the user's consent.
export function modelName(model, showCustom) {
  if (!model) return undefined;
  const known = [model.provider, 'anthropic', 'openai', 'google'].map((provider) => bundled(provider, model.id)).find(Boolean);
  if (known) return tidy(known);
  if (showCustom) return tidy(model.name || model.id);
  // Claude behind a gateway or on a cloud account: name the family, never the ID.
  const [, family, major, minor] = /claude-(opus|sonnet|haiku|fable)-(\d{1,2})(?:[-.](\d{1,2}))?(?!\d)/.exec(model.id) ?? [];
  if (family) return `${family[0].toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ''}`;
  return 'Custom model';
}
