import { ensureModelFiles } from './models';

/** Makes sure the model files used by the end-to-end tests are available locally. */
export default async function globalSetup(): Promise<void> {
  await ensureModelFiles();
}
