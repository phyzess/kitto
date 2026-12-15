export type PlatformDirectory = 'macos' | 'linux' | 'windows';

export function platformOverlay(platform: string = process.platform): PlatformDirectory | null {
  if (platform === 'darwin' || platform === 'macos') return 'macos';
  if (platform === 'linux') return 'linux';
  if (platform === 'win32' || platform === 'windows') return 'windows';
  return null;
}
