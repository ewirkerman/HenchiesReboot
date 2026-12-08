import { normalizeGameRoom, removeUndefinedFields } from '../src/firestore_utils.js';

describe('removeUndefinedFields', () => {
    test('omits undefined object fields recursively and preserves array positions', () => {
        class MatchMetadata {
            constructor() {
                this.optional = undefined;
                this.value = 'kept';
            }
        }

        const payload = {
            type: 'ENTITY_ACTION',
            abilityId: undefined,
            metadata: { targetId: undefined, selected: 'target-1' },
            matchMetadata: new MatchMetadata(),
            values: [undefined, { optional: undefined, value: 1 }]
        };

        expect(removeUndefinedFields(payload)).toEqual({
            type: 'ENTITY_ACTION',
            metadata: { selected: 'target-1' },
            matchMetadata: { value: 'kept' },
            values: [null, { value: 1 }]
        });
    });

});

describe('normalizeGameRoom', () => {
    test('uses the Firestore document ID when the stored gameId is missing or stale', () => {
        expect(normalizeGameRoom({ status: 'active' }, 'room-123')).toEqual({
            status: 'active',
            gameId: 'room-123'
        });
        expect(normalizeGameRoom({ gameId: 'stale-id', status: 'active' }, 'room-123').gameId).toBe('room-123');
    });
});
