import { fileURLToPath, pathToFileURL } from 'node:url';
import { imageHostContext, startController } from '../dist/apps/controller/src/main.js';
import { createWindowsNativeSelection } from '../dist/apps/controller/src/native-selection/windows.js';
import { ConfigurationError, PortInUseError } from '../dist/apps/controller/src/config.js';
import { StorageError, OperationError } from '../dist/apps/controller/src/modules/storage/index.js';
import { ExecutionError } from '../dist/apps/controller/src/modules/execution/index.js';

/** Composition of the image (`npm start` in the container). Git, gh, OMP and Maestri have fixed paths and are never chosen here.
 * Storage is always <installation>/var/factory unless FACTORY_STATE_DIR is set. */
export function hostContext() {
  const context = imageHostContext();
  if (process.platform !== 'win32') return context;
  return { ...context, ...createWindowsNativeSelection(fileURLToPath(new URL('../', import.meta.url))) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await startController(hostContext());
  } catch (error) {
    if (error instanceof PortInUseError) {
      console.error(`Erro: a porta ${error.port} já está em uso. Defina outra porta em FACTORY_PORT ou encerre o processo que a ocupa.`);
    } else {
      // Native startup logs never include argv, inherited environment or raw errors.
      const code = error instanceof ConfigurationError || error instanceof StorageError || error instanceof OperationError || error instanceof ExecutionError ? error.code : 'HOST_STARTUP_FAILED';
      console.error(JSON.stringify({ level: 'error', code, message: 'The local controller could not start. Check installation, configuration, storage, lock and available native capabilities.' }));
    }
    process.exitCode = 1;
  }
}
