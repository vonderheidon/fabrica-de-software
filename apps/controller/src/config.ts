import { posix, resolve } from 'node:path';
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

const Environment = Type.Object({
  NODE_ENV: Type.Union([Type.Literal('production'), Type.Literal('development'), Type.Literal('test')]),
  FACTORY_BIND_HOST: Type.Union([Type.Literal('127.0.0.1'), Type.Literal('0.0.0.0')]),
  FACTORY_PORT: Type.String({ pattern: '^[1-9][0-9]{0,4}$' }),
  FACTORY_LOG_LEVEL: Type.Union(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'].map((level) => Type.Literal(level))),
}, { additionalProperties: false });
type Environment = Static<typeof Environment>;

export class ConfigurationError extends Error {
  readonly code = 'CONFIGURATION_INVALID';
  constructor() { super('Invalid controller configuration'); }
}

/** The configured port is already bound by another process. Carries only the port, never the raw listen error. */
export class PortInUseError extends Error {
  readonly code = 'PORT_IN_USE';
  constructor(readonly port: number) { super(`Port ${port} is already in use`); }
}

export interface ControllerConfiguration {
  /** Listen address. `0.0.0.0` is for the container, whose published port is bound to the host loopback. */
  readonly host: '127.0.0.1' | '0.0.0.0';
  readonly port: number;
  readonly browserOrigin: string;
  readonly dataDirectory: string;
  /** Pasta dos projetos in the container. Fixed: the compose mounts `./projetos` here. */
  readonly projectsDirectory: string;
  /** Where the compose mounts the Pasta dos projetos on the computer (FACTORY_PROJECTS_HOST_PATH); displayed and copied only. */
  readonly projectsHostPath: string | null;
  /** `container_name` of the compose service (FACTORY_CONTAINER_NAME); names the container in the VS Code attach link. */
  readonly containerName: string;
  readonly logLevel: string;
}

export const projectsDirectory = '/projetos';

function hostPath(value: string | undefined): string | null {
  if (value === undefined || value === '') return null;
  if (value.length > 4096 || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) throw new ConfigurationError();
  // A Windows path (drive letter or backslash) completed by the compose with "/projetos" keeps a single separator.
  return /^[A-Za-z]:[\\/]/.test(value) || value.includes('\\') ? value.replaceAll('/', '\\') : value;
}

function containerName(value: string | undefined): string {
  const name = value === undefined || value === '' ? 'fabrica' : value;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name)) throw new ConfigurationError();
  return name;
}

/** Absolute, normalized POSIX path without trailing slash (so never the filesystem root). */
function stateDirectory(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!posix.isAbsolute(value) || value.endsWith('/') || posix.normalize(value) !== value || /[\x00-\x1f\\]/.test(value)) throw new ConfigurationError();
  return value;
}

export function loadConfiguration(
  environment: Readonly<Record<string, string | undefined>>,
  installationRoot: string,
): ControllerConfiguration {
  const raw = {
    NODE_ENV: environment.NODE_ENV ?? 'production',
    FACTORY_BIND_HOST: environment.FACTORY_BIND_HOST ?? '127.0.0.1',
    FACTORY_PORT: environment.FACTORY_PORT ?? '4310',
    FACTORY_LOG_LEVEL: environment.FACTORY_LOG_LEVEL ?? 'info',
  };
  if (!Value.Check(Environment, raw)) throw new ConfigurationError();
  const port = Number(raw.FACTORY_PORT);
  if (port > 65_535) throw new ConfigurationError();
  // The browser always reaches the panel through the host loopback, whatever address the process listens on.
  const origin = `http://127.0.0.1:${port}`;
  if (environment.FACTORY_BROWSER_ORIGIN !== undefined && environment.FACTORY_BROWSER_ORIGIN !== origin) {
    throw new ConfigurationError();
  }
  return Object.freeze({
    host: raw.FACTORY_BIND_HOST,
    port,
    browserOrigin: origin,
    dataDirectory: stateDirectory(environment.FACTORY_STATE_DIR) ?? resolve(installationRoot, 'var/factory'),
    projectsDirectory,
    projectsHostPath: hostPath(environment.FACTORY_PROJECTS_HOST_PATH),
    containerName: containerName(environment.FACTORY_CONTAINER_NAME),
    logLevel: raw.FACTORY_LOG_LEVEL,
  });
}
