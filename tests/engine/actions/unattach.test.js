import { GameEngine } from '../../../src/engine/index.js';
import { UnattachAction } from '../../../src/engine/actions/unattach.js';
import { createTestState, createTestUnit } from '../../test_utils.js';

describe('UnattachAction', () => {
    it('restores host references from state and clears them on unattach', () => {
        const state = createTestState();
        const host = createTestUnit({ instanceId: 'host1', ownerId: 'player1' });
        const attachment = {
            instanceId: 'equipment1',
            ownerId: 'player1',
            type: 'equipment',
            readiness: 0
        };
        host.attachments = [attachment];
        state.players.player1.lines.mid.push(host);

        const restoredState = JSON.parse(JSON.stringify(state));
        const restoredHost = restoredState.players.player1.lines.mid[0];
        const restoredAttachment = restoredHost.attachments[0];
        const engine = new GameEngine(restoredState);

        expect(restoredAttachment.host).toBe(restoredHost);

        new UnattachAction({ target: restoredAttachment }).execute(engine);

        expect(restoredAttachment.host).toBeUndefined();
        expect(restoredHost.attachments).not.toContain(restoredAttachment);
        expect(restoredState.equator).toContain(restoredAttachment);
    });
});
