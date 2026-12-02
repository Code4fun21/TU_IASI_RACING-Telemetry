const GEAR_MULTIPLIERS = {
    1: 141.7,
    2: 108.83,
    3: 86.69,
    4: 72.75
};

export const GPS_SPEED_OFFSET_SEC = 0.9;

export function alignGpsSpeed(values, timeMs, fs = 25, offsetSec = GPS_SPEED_OFFSET_SEC) {
    if (!values || values.length === 0) return values;
    const n = values.length;

    let effectiveFs = Number.isFinite(fs) && fs > 0 ? fs : 25;
    if (timeMs && timeMs.length >= 2) {
        const dtMs = (timeMs[timeMs.length - 1] - timeMs[0]) / (timeMs.length - 1);
        if (Number.isFinite(dtMs) && dtMs > 0) {
            effectiveFs = 1000 / dtMs;
        }
    }

    const k = Math.round(offsetSec * effectiveFs);
    const out = new Float64Array(n);
    if (k === 0) {
        for (let i = 0; i < n; i++) out[i] = values[i];
        return out;
    }

    let fallbackVal = NaN;
    for (let i = 0; i < n; i++) {
        if (Number.isFinite(values[i])) {
            fallbackVal = values[i];
            break;
        }
    }

    for (let i = 0; i < n; i++) {
        const srcIdx = i + k;
        if (srcIdx >= 0 && srcIdx < n && Number.isFinite(values[srcIdx])) {
            fallbackVal = values[srcIdx];
        }
        out[i] = fallbackVal;
    }

    return out;
}

const resolveSamplingRate = (timeMs, fs) => {
    if (Number.isFinite(fs) && fs > 0) return fs;
    if (Array.isArray(timeMs) || ArrayBuffer.isView(timeMs)) {
        if (timeMs.length >= 2) {
            const dtMs = (timeMs[timeMs.length - 1] - timeMs[0]) / (timeMs.length - 1);
            if (Number.isFinite(dtMs) && dtMs > 0) {
                return 1000 / dtMs;
            }
        }
    }
    return 25;
};

export function computeVirtualRpm({ rawChannels, derivedChannels, timeMs, fs }) {
    const speedSrc = rawChannels?.GPS_Speed || derivedChannels?.GPS_Speed;
    const gearSrc = rawChannels?.Gear || rawChannels?.gear || derivedChannels?.Gear;

    if (!speedSrc || !gearSrc || speedSrc.length === 0 || gearSrc.length === 0) {
        return null;
    }

    const n = Math.min(speedSrc.length, gearSrc.length);
    const effectiveFs = resolveSamplingRate(timeMs, fs);
    const k = Math.max(1, Math.round(0.9 * effectiveFs));
    const dtMs = 1000 / effectiveFs;

    let firstValidSpeed = 0;
    for (let i = 0; i < n; i++) {
        if (Number.isFinite(speedSrc[i])) {
            firstValidSpeed = speedSrc[i];
            break;
        }
    }

    const vShift = new Float64Array(n);
    let lastValidSpeed = firstValidSpeed;
    for (let i = 0; i < n; i++) {
        const srcIdx = i + k;
        if (srcIdx < n && Number.isFinite(speedSrc[srcIdx])) {
            lastValidSpeed = speedSrc[srcIdx];
        }
        vShift[i] = lastValidSpeed;
    }

    const vCorr = new Float64Array(n);
    vCorr[0] = vShift[0];
    for (let i = 1; i < n; i++) {
        vCorr[i] = 0.75 * vCorr[i - 1] + 0.25 * vShift[i];
    }

    const gClean = new Int32Array(n);
    let initialGear = Number.isFinite(gearSrc[0]) ? Math.round(gearSrc[0]) : 0;
    if (initialGear === 0 && vCorr[0] > 30) {
        for (let i = 1; i < n; i++) {
            if (Number.isFinite(gearSrc[i]) && Math.round(gearSrc[i]) !== 0) {
                initialGear = Math.round(gearSrc[i]);
                break;
            }
        }
    }
    gClean[0] = initialGear;

    for (let i = 1; i < n; i++) {
        const rawG = Number.isFinite(gearSrc[i]) ? Math.round(gearSrc[i]) : NaN;
        if (!Number.isFinite(rawG) || (rawG === 0 && vCorr[i] > 30)) {
            gClean[i] = gClean[i - 1];
        } else {
            gClean[i] = rawG;
        }
    }

    const values = new Float64Array(n);
    for (let i = 0; i < n; i++) {
        const mult = GEAR_MULTIPLIERS[gClean[i]] || 0;
        const est = vCorr[i] * mult;
        values[i] = Number.isFinite(est) && est > 0 ? est : 0;
    }

    const flagReasons = new Array(n).fill(null);
    for (let i = 0; i < n; i++) {
        const rawG = Number.isFinite(gearSrc[i]) ? Math.round(gearSrc[i]) : NaN;
        if (rawG === 0 && vCorr[i] > 30) {
            const endHold = Math.min(n - 1, i + 3);
            for (let j = i; j <= endHold; j++) {
                flagReasons[j] = "false_neutral_flare";
            }
        } else if (i > 0 && gClean[i] !== gClean[i - 1]) {
            if (!flagReasons[i]) {
                flagReasons[i] = "gear_shift";
            }
        } else if (gClean[i] === 1 && vCorr[i] < 25) {
            if (!flagReasons[i]) {
                flagReasons[i] = "clutch_slip";
            }
        }
    }

    const anomalies = [];
    let winStart = -1;
    let winReason = null;

    const pushWindow = (startIdx, endIdx, reason) => {
        const startMs = Number.isFinite(timeMs?.[startIdx]) ? timeMs[startIdx] : startIdx * dtMs;
        const rawEndMs = Number.isFinite(timeMs?.[endIdx]) ? timeMs[endIdx] : endIdx * dtMs;
        const endMs = rawEndMs > startMs ? rawEndMs : startMs + dtMs;
        anomalies.push({
            startIdx,
            endIdx,
            startMs,
            endMs,
            startTime: startMs,
            endTime: endMs,
            start: startMs,
            end: endMs,
            type: reason,
            reason
        });
    };

    for (let i = 0; i < n; i++) {
        const r = flagReasons[i];
        if (r) {
            if (winStart === -1) {
                winStart = i;
                winReason = r;
            } else if (r !== winReason) {
                pushWindow(winStart, i - 1, winReason);
                winStart = i;
                winReason = r;
            }
        } else if (winStart !== -1) {
            pushWindow(winStart, i - 1, winReason);
            winStart = -1;
            winReason = null;
        }
    }

    if (winStart !== -1) {
        pushWindow(winStart, n - 1, winReason);
    }

    return { values, anomalies };
}