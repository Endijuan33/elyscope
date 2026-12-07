import { errMsg, logger } from '../log.js';
import { publish } from '../posting/index.js';
import { tripKill } from '../state.js';

const log = logger('agent');

/** Creates KILL (never removes it) and tells the owner. Only a human removes KILL. */
export async function tripKillAndAlert(reason: string, at: number): Promise<void> {
  tripKill(reason, 'agent');
  log.error('KILL tripped', { reason });
  try {
    await publish('alert', `kill:${at}`, {
      level: 'error',
      message: `KILL tripped by the agent: ${reason}. Nothing is sent, sells included, until a human removes the KILL file.`,
    });
  } catch (e) {
    log.warn('kill alert not posted', { error: errMsg(e) });
  }
}
