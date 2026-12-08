import { kittoHome } from '../lib/kitto-home.ts';
import { updateNotice } from '../lib/update-notice.ts';
import type { PiExtensionApi, PiSessionContext } from '../types/kitto.d.ts';

export default function kitto(pi: PiExtensionApi): void {
  pi.on('session_start', (_event: unknown, ctx: PiSessionContext) => {
    if (!ctx.hasUI || process.env.KITTO_UPDATE_CHECK === '0') return;
    void updateNotice(kittoHome())
      .then((notice: string | undefined) => {
        if (notice) ctx.ui.notify(notice, 'info');
      })
      .catch(() => {});
  });
}
