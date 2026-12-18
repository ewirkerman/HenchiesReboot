import { Action } from './core.js';
import { resolveTargetById } from '../targeting.js';
import { findEntityLocation, getOwnerId, lookupCatalogAbility } from '../utils.js';

function formatEntityDiag(state, entity) {
    if (!entity) return 'none';
    const name = entity.name || 'Unnamed';
    const cardId = entity.id || entity.cardId || 'no-id';
    const instanceId = entity.instanceId || 'no-instance';
    const type = entity.type || 'unknown';
    const loc = state?.players ? findEntityLocation(state, entity) : null;
    const owner = entity.ownerId || loc?.playerId || (state?.players ? getOwnerId(state, entity) : null) || 'unknown';
    const zone = loc
        ? (loc.host ? `attachment(host=${loc.host.name || loc.host.instanceId || 'unknown'})` : loc.zone)
        : 'unlocated';
    return `'${name}' [cardId=${cardId}, instanceId=${instanceId}, type=${type}, owner=${owner}, zone=${zone}]`;
}

export class CustomScriptAction extends Action {
    execute(engine) {
        if (this.payload.script) {
            const actionDepth = this.getLogDepth(engine);
            const originalPush = engine.state.history_log.push;
            const originalPushDescriptor = Object.getOwnPropertyDescriptor(engine.state.history_log, 'push');
            let manualTarget = null;

            try {
                engine.state.history_log.push = function (...args) {
                    const formattedArgs = args.map(arg => {
                        if (typeof arg === 'string') {
                            return { text: arg, depth: actionDepth };
                        }
                        return arg;
                    });
                    return originalPush.apply(this, formattedArgs);
                };

                const cleanScript = this.payload.script
                    .replace(/\\\[/g, '[')
                    .replace(/\\\]/g, ']')
                    .replace(/\\_/g, '_');

                // Extract the player's manual choice from the activation event
                const eventCtx = this.payload.eventContext || {};
                const tunneledTargetId = eventCtx.abilityTargetId || eventCtx.eventContext?.abilityTargetId;

                if (tunneledTargetId) {
                    manualTarget = resolveTargetById(engine.state, tunneledTargetId);
                } else if (eventCtx.target) {
                    manualTarget = eventCtx.target;
                }

                // Inject 'source', 'manualTarget', and 'paramX' into the script environment
                const fn = new Function('state', 'target', 'source', 'manualTarget', 'params', 'engine', 'actionDepth', 'paramX', '"use strict";\n' + cleanScript);
                fn(engine.state, this.payload.target, this.payload.source, manualTarget, this.payload, engine, actionDepth, this.payload.paramX);
            } catch (e) {
                const owningCard = this.payload._abilitySource || this.payload.abilitySource || this.payload.source;
                const resolvedAb = this.payload.sourceAbilityId
                    ? lookupCatalogAbility(engine.state, this.payload.sourceAbilityId, owningCard)
                    : null;

                let abilityDesc = this.payload.sourceAbilityId || 'Unknown';
                if (resolvedAb) {
                    abilityDesc = `'${resolvedAb.name || 'Unnamed'}' (abilityId=${resolvedAb.abilityId || this.payload.sourceAbilityId})`;
                } else if (this.payload.sourceAbilityName) {
                    abilityDesc = `'${this.payload.sourceAbilityName}' (abilityId=${this.payload.sourceAbilityId || 'unknown'})`;
                }

                const roleInvertedNote = (owningCard && owningCard !== this.payload.source)
                    ? ` | ActionSource=${formatEntityDiag(engine.state, this.payload.source)}`
                    : '';

                console.error(
                    `[Engine] Custom script action error on Card ${formatEntityDiag(engine.state, owningCard)} | ` +
                    `Ability ${abilityDesc}${roleInvertedNote} | ` +
                    `Target=${formatEntityDiag(engine.state, this.payload.target)}` +
                    `${manualTarget ? ` | ManualTarget=${formatEntityDiag(engine.state, manualTarget)}` : ''}\n` +
                    `Script: ${String(this.payload.script).trim()}`,
                    e
                );
            } finally {
                if (originalPushDescriptor) {
                    Object.defineProperty(engine.state.history_log, 'push', originalPushDescriptor);
                } else {
                    delete engine.state.history_log.push;
                }
            }
        }
    }
}