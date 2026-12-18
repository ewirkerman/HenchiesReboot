import { Action } from './core.js';
import { findEntityLocation, isFieldZone, moveEntity } from '../utils.js';

const VALID_FIELD_SOURCE_ZONES = new Set(['hand', 'discard', 'deck']);

export class FieldAction extends Action {
    resolveDefaultDestination(target) {
        if (!target) return 'back';
        if (target.type === 'artifact' || target.type === 'equipment') return 'equator';
        if (target.type === 'boon') return 'avatar';
        if (target.type === 'unit') {
            target.defaultLine = target.defaultLine || 'mid';
            return target.defaultLine;
        }
        return 'back';
    }

    execute(engine) {
        const target = this.payload.target;
        if (!target || target.type === 'spell') return;

        const loc = findEntityLocation(engine, target);
        const allowUnlocated = Boolean(this.payload._allowUnlocated);
        if (loc) {
            if (!VALID_FIELD_SOURCE_ZONES.has(loc.zone)) return;
        } else if (!allowUnlocated) {
            return;
        }

        const ownerId =
            this.payload._ownerId ||
            loc?.playerId ||
            target.ownerId ||
            engine.state.activePlayerId;

        if (target.type === 'unit') {
            target.defaultLine = target.defaultLine || 'mid';
        }

        const defaultDest = this.resolveDefaultDestination(target);
        let destZone = String(this.payload.destination || defaultDest).toLowerCase();
        if (destZone === 'field' || destZone === 'board') {
            destZone = defaultDest;
        }

        moveEntity(engine, target, ownerId, destZone);

        if (!isFieldZone(destZone)) {
            this.payload.preventReaction = true;
            return;
        }

        if (typeof this.payload._onPlaced === 'function') {
            this.payload._onPlaced(engine, target, destZone);
        } else if (target.type === 'unit') {
            target.line = destZone;
        }

        if (!this.payload._suppressHistoryLog && !engine.state?.simulation) {
            engine.state.history_log.push({
                text: `✨ '${target.name}' was fielded.`,
                depth: this.getLogDepth(engine)
            });
        }
    }
}