import { Action, ACTION_REGISTRY } from './core.js';
import { cloneEntityFast, findEntityLocation, isFieldZone } from '../utils.js';
import { FieldAction } from './field.js';

export class ReviveAction extends Action {
    execute(engine) {
        const loc = findEntityLocation(engine, this.payload.target);
        if (loc && loc.zone === 'discard') {
            let target = loc.array[loc.index];
            // Isolate copy-on-write discard pile entities during simulations before mutating stats/lines.
            if (engine.state?.simulation && target?._cowPile) {
                target = cloneEntityFast(target, null);
                target._cowPile = false;
                loc.array[loc.index] = target;
            }
            this.payload.target = target;

            let destZone = (target.type === 'artifact' || target.type === 'equipment')
                ? 'equator'
                : (target.type === 'boon' ? 'avatar' : 'back');

            if (target.type === 'unit') {
                target.defaultLine = target.defaultLine || 'mid';
                destZone = target.defaultLine;
            }

            if (target.type !== 'spell' && isFieldZone(destZone)) {
                const FieldActionClass = ACTION_REGISTRY['FIELD'] || FieldAction;
                const fielded = new FieldActionClass({
                    source: this.payload.source,
                    target,
                    destination: destZone,
                    eventContext: this.payload.eventContext,
                    actingPlayerId: this.payload.actingPlayerId || loc.playerId,
                    _ownerId: loc.playerId,
                    _suppressHistoryLog: true,
                    _onPlaced: (eng, placed, finalZone) => {
                        if (placed.type === 'unit') {
                            placed.line = finalZone;
                            // Override default moveEntity maxHealth restoration so revived units enter at 1 HP.
                            placed.health = 1;
                        }
                        if (!eng.state?.simulation) {
                            eng.state.history_log.push({
                                text: `🧟 '${placed.name}' was revived from the discard pile.`,
                                depth: this.getLogDepth(eng)
                            });
                        }
                    }
                }).run(engine);

                if (!fielded) {
                    this.payload.cancelled = true;
                    this.payload.preventReaction = true;
                }
            }
        }
    }
}