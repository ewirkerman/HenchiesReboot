function getStoredGameState(match) {
    if (!match?.turn_start_state) return null;
    if (typeof match.turn_start_state === 'object') return match.turn_start_state;
    try {
        return JSON.parse(match.turn_start_state);
    } catch {
        return null;
    }
}

function getPlayerName(match, slot, state) {
    return match?.players?.[`${slot}Name`] ||
        match?.players?.[slot]?.name ||
        state?.players?.[slot]?.name ||
        null;
}

export function getMatchPlayerSlot(match, uid, username) {
    const slots = ['player1', 'player2'];
    if (uid) {
        const uidSlot = slots.find(slot => match?.playerUids?.[slot] === uid);
        if (uidSlot) return uidSlot;
    }

    const state = getStoredGameState(match);
    return slots.find(slot => getPlayerName(match, slot, state) === username) || null;
}

export function getMatchOpponentName(match, uid, username) {
    const playerSlot = getMatchPlayerSlot(match, uid, username);
    if (playerSlot) {
        const opponentSlot = playerSlot === 'player1' ? 'player2' : 'player1';
        const state = getStoredGameState(match);
        if (state?.players?.[opponentSlot]?.isDummy) return 'Waiting...';
        const opponentName = getPlayerName(match, opponentSlot, state);
        if (opponentName) return opponentName;
    }

    return match?.participants?.find(participant => participant !== username) || 'Opponent';
}
