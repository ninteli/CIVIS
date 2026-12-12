const {
  ChannelType,
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  GuildScheduledEventStatus,
} = require('discord.js');
const { normalizeKey, extractSnowflakeId } = require('./channel-types');

const MAX_EVENT_NAME_LEN = 100;
const MAX_EVENT_DESC_LEN = 1000;
const MAX_EVENT_LOCATION_LEN = 100;
const MAX_FUTURE_HORIZON_MS = 5 * 365 * 24 * 60 * 60 * 1000;

const EVENT_SUPPORTED_CHANNEL_TYPES = new Set([
  ChannelType.GuildVoice,
  ChannelType.GuildStageVoice,
]);

const EVENT_ENTITY_TYPE_LABELS = {
  [GuildScheduledEventEntityType.StageInstance]: 'Salon de conference',
  [GuildScheduledEventEntityType.Voice]: 'Salon vocal',
  [GuildScheduledEventEntityType.External]: 'Lieu externe',
};

const EVENT_STATUS_LABELS = {
  [GuildScheduledEventStatus.Scheduled]: 'Planifie',
  [GuildScheduledEventStatus.Active]: 'En cours',
  [GuildScheduledEventStatus.Completed]: 'Termine',
  [GuildScheduledEventStatus.Canceled]: 'Annule',
};

const WEEKDAY_NAMES_FR = [
  'dimanche',
  'lundi',
  'mardi',
  'mercredi',
  'jeudi',
  'vendredi',
  'samedi',
];

const WEEKDAY_MAP = {
  dimanche: 0,
  sunday: 0,
  lundi: 1,
  monday: 1,
  mardi: 2,
  tuesday: 2,
  mercredi: 3,
  wednesday: 3,
  jeudi: 4,
  thursday: 4,
  vendredi: 5,
  friday: 5,
  samedi: 6,
  saturday: 6,
};

const MONTH_MAP = {
  janvier: 1,
  janv: 1,
  jan: 1,
  january: 1,
  fevrier: 2,
  fevr: 2,
  fev: 2,
  february: 2,
  feb: 2,
  mars: 3,
  mar: 3,
  march: 3,
  avril: 4,
  avr: 4,
  april: 4,
  apr: 4,
  mai: 5,
  may: 5,
  juin: 6,
  june: 6,
  jun: 6,
  juillet: 7,
  juil: 7,
  july: 7,
  jul: 7,
  aout: 8,
  august: 8,
  aug: 8,
  septembre: 9,
  sept: 9,
  sep: 9,
  september: 9,
  octobre: 10,
  oct: 10,
  october: 10,
  novembre: 11,
  nov: 11,
  november: 11,
  decembre: 12,
  dec: 12,
  december: 12,
};

function resolveEventEntityType(raw) {
  if (raw === GuildScheduledEventEntityType.StageInstance || raw === 1 || String(raw).trim() === '1') {
    return {
      ok: true,
      type: GuildScheduledEventEntityType.StageInstance,
      key: 'stage',
      label: EVENT_ENTITY_TYPE_LABELS[GuildScheduledEventEntityType.StageInstance],
    };
  }
  if (raw === GuildScheduledEventEntityType.Voice || raw === 2 || String(raw).trim() === '2') {
    return {
      ok: true,
      type: GuildScheduledEventEntityType.Voice,
      key: 'voice',
      label: EVENT_ENTITY_TYPE_LABELS[GuildScheduledEventEntityType.Voice],
    };
  }
  if (raw === GuildScheduledEventEntityType.External || raw === 3 || String(raw).trim() === '3') {
    return {
      ok: true,
      type: GuildScheduledEventEntityType.External,
      key: 'external',
      label: EVENT_ENTITY_TYPE_LABELS[GuildScheduledEventEntityType.External],
    };
  }

  const norm = normalizeKey(raw).replace(/[\s-]+/g, '_');
  if (['stage', 'stage_instance', 'stageinstance', 'conference', 'scene', 'salon_de_conference', 'salon_conference'].includes(norm)) {
    return {
      ok: true,
      type: GuildScheduledEventEntityType.StageInstance,
      key: 'stage',
      label: EVENT_ENTITY_TYPE_LABELS[GuildScheduledEventEntityType.StageInstance],
    };
  }
  if (['voice', 'vocal', 'vocale', 'voix', 'salon_vocal', 'salon_voix'].includes(norm)) {
    return {
      ok: true,
      type: GuildScheduledEventEntityType.Voice,
      key: 'voice',
      label: EVENT_ENTITY_TYPE_LABELS[GuildScheduledEventEntityType.Voice],
    };
  }
  if (['external', 'externe', 'lieu', 'lieu_externe', 'autre', 'other'].includes(norm)) {
    return {
      ok: true,
      type: GuildScheduledEventEntityType.External,
      key: 'external',
      label: EVENT_ENTITY_TYPE_LABELS[GuildScheduledEventEntityType.External],
    };
  }

  return {
    ok: false,
    error:
      'Type de lieu invalide ("' +
      String(raw ?? '') +
      '"). Utilise "external" (lieu externe), "voice" (salon vocal) ou "stage" (salon conference).',
  };
}

function getEventEntityTypeLabel(type) {
  return EVENT_ENTITY_TYPE_LABELS[type] || String(type ?? 'inconnu');
}

function getEventEntityTypeKey(type) {
  if (type === GuildScheduledEventEntityType.StageInstance) return 'stage';
  if (type === GuildScheduledEventEntityType.Voice) return 'voice';
  if (type === GuildScheduledEventEntityType.External) return 'external';
  return 'unknown';
}

function getEventStatusLabel(status) {
  return EVENT_STATUS_LABELS[status] || String(status ?? 'inconnu');
}

function extractEventTitleArg(args, { isEdit = false } = {}) {
  if (!args || typeof args !== 'object') return undefined;
  if (isEdit) {
    if (args.title !== undefined) return args.title;
    if (args.new_title !== undefined) return args.new_title;
    if (args.new_name !== undefined) return args.new_name;
    if (args.name !== undefined) return args.name;
    return undefined;
  }
  if (args.title !== undefined) return args.title;
  if (args.name !== undefined) return args.name;
  return undefined;
}

function extractEventRefArg(args, { allowTitleFallback = false } = {}) {
  if (!args || typeof args !== 'object') return undefined;
  if (args.event !== undefined) return args.event;
  if (args.event_id !== undefined) return args.event_id;
  if (args.id !== undefined) return args.id;
  if (allowTitleFallback) {
    if (args.title !== undefined) return args.title;
    if (args.name !== undefined) return args.name;
  }
  return undefined;
}

function extractEventStartArg(args) {
  if (!args || typeof args !== 'object') return undefined;
  if (args.start_time !== undefined) return args.start_time;
  if (args.start !== undefined) return args.start;
  if (args.scheduled_start_time !== undefined) return args.scheduled_start_time;
  if (args.scheduledStartTime !== undefined) return args.scheduledStartTime;
  if (args.debut !== undefined) return args.debut;
  return undefined;
}

function extractEventEndArg(args) {
  if (!args || typeof args !== 'object') return undefined;
  if (args.end_time !== undefined) return args.end_time;
  if (args.end !== undefined) return args.end;
  if (args.scheduled_end_time !== undefined) return args.scheduled_end_time;
  if (args.scheduledEndTime !== undefined) return args.scheduledEndTime;
  if (args.fin !== undefined) return args.fin;
  return undefined;
}

function extractEventEntityTypeArg(args) {
  if (!args || typeof args !== 'object') return undefined;
  if (args.entity_type !== undefined) return args.entity_type;
  if (args.entityType !== undefined) return args.entityType;
  if (args.type !== undefined) return args.type;
  return undefined;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatLocalIsoWithOffset(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(d.getTime())) return '';
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absOffset = Math.abs(offsetMin);
  const offH = pad2(Math.floor(absOffset / 60));
  const offM = pad2(absOffset % 60);
  return (
    d.getFullYear() +
    '-' +
    pad2(d.getMonth() + 1) +
    '-' +
    pad2(d.getDate()) +
    'T' +
    pad2(d.getHours()) +
    ':' +
    pad2(d.getMinutes()) +
    ':' +
    pad2(d.getSeconds()) +
    sign +
    offH +
    ':' +
    offM
  );
}

function formatCurrentDateTimeContext(now = new Date()) {
  const d = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  const weekday = WEEKDAY_NAMES_FR[d.getDay()] || 'lundi';
  return (
    'Date et heure actuelles : ' +
    weekday +
    ' ' +
    pad2(d.getDate()) +
    '/' +
    pad2(d.getMonth() + 1) +
    '/' +
    d.getFullYear() +
    ' ' +
    pad2(d.getHours()) +
    ':' +
    pad2(d.getMinutes()) +
    ' (ISO: ' +
    formatLocalIsoWithOffset(d) +
    ')'
  );
}

function formatEventDateDisplay(dateOrMs) {
  if (dateOrMs === null || dateOrMs === undefined || dateOrMs === '') return '—';
  const d = dateOrMs instanceof Date ? dateOrMs : new Date(dateOrMs);
  if (!Number.isFinite(d.getTime())) return '—';
  const unixSec = Math.floor(d.getTime() / 1000);
  return (
    pad2(d.getDate()) +
    '/' +
    pad2(d.getMonth() + 1) +
    '/' +
    d.getFullYear() +
    ' ' +
    pad2(d.getHours()) +
    ':' +
    pad2(d.getMinutes()) +
    ` (<t:${unixSec}:F>)`
  );
}

function buildValidLocalDate(year, month, day, hours, minutes, seconds = 0) {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    !Number.isInteger(hours) ||
    !Number.isInteger(minutes) ||
    !Number.isInteger(seconds)
  ) {
    return null;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59 || seconds < 0 || seconds > 59) {
    return null;
  }
  const d = new Date(year, month - 1, day, hours, minutes, seconds, 0);
  if (
    !Number.isFinite(d.getTime()) ||
    d.getFullYear() !== year ||
    d.getMonth() !== month - 1 ||
    d.getDate() !== day ||
    d.getHours() !== hours ||
    d.getMinutes() !== minutes ||
    d.getSeconds() !== seconds
  ) {
    return null;
  }
  return d;
}

function parseTimeParts(rawHours, rawMinutesColon, rawMinutesH, rawSeconds) {
  if (rawHours === undefined) return null;
  const hours = Number.parseInt(rawHours, 10);
  const minutesStr = rawMinutesColon !== undefined ? rawMinutesColon : rawMinutesH;
  const minutes = minutesStr !== undefined ? Number.parseInt(minutesStr, 10) : 0;
  const seconds = rawSeconds !== undefined ? Number.parseInt(rawSeconds, 10) : 0;
  if (
    !Number.isInteger(hours) ||
    !Number.isInteger(minutes) ||
    !Number.isInteger(seconds) ||
    hours < 0 ||
    hours > 23 ||
    minutes < 0 ||
    minutes > 59 ||
    seconds < 0 ||
    seconds > 59
  ) {
    return { invalid: true };
  }
  return { hours, minutes, seconds };
}

function toDateResult(date) {
  return {
    ok: true,
    date,
    iso: date.toISOString(),
    timestampMs: date.getTime(),
  };
}

function parseNumericTimestamp(num) {
  if (!Number.isFinite(num) || num <= 0) return null;
  if (num >= 1e8 && num < 1e12) {
    return new Date(Math.round(num * 1000));
  }
  if (num >= 1e12) {
    return new Date(Math.round(num));
  }
  return null;
}

function parseDurationRelativeDeltaMs(norm) {
  const hmMatch = /^(?:\+)?(\d+)\s*h\s*(\d{1,2})\s*(?:m(?:in(?:utes?)?)?)?$/.exec(norm);
  if (hmMatch) {
    const rawHourStr = hmMatch[1];
    const h = Number.parseInt(rawHourStr, 10);
    const m = Number.parseInt(hmMatch[2], 10);
    const explicitPlus = norm.startsWith('+') || /(?:m|min|minute|minutes)$/.test(norm);
    // Distinguish duration (e.g. "1h30", "+2h15") from time-of-day (e.g. "22h30", "02h30")
    if (explicitPlus || (!rawHourStr.startsWith('0') && h >= 1 && h <= 6)) {
      if (m >= 0 && m < 60 && (h > 0 || m > 0)) {
        return (h * 60 + m) * 60_000;
      }
    }
  }

  const singleUnitMatch =
    /^(?:\+)?(\d+(?:[.,]\d+)?)\s*(h|heure|heures|hr|hrs|hour|hours|m|min|mins|minute|minutes|j|jour|jours|d|day|days)$/.exec(
      norm
    );
  if (singleUnitMatch) {
    const val = Number.parseFloat(singleUnitMatch[1].replace(',', '.'));
    const unit = singleUnitMatch[2];
    const explicitPlus = norm.startsWith('+');
    if (!Number.isFinite(val) || val <= 0) return null;

    if (unit === 'h') {
      const isBareSmallHour = !explicitPlus && !singleUnitMatch[1].startsWith('0') && val >= 1 && val <= 6;
      if (!explicitPlus && !isBareSmallHour) {
        return null;
      }
      return Math.round(val * 3_600_000);
    }
    if (['heure', 'heures', 'hr', 'hrs', 'hour', 'hours'].includes(unit)) {
      return Math.round(val * 3_600_000);
    }
    if (['m', 'min', 'mins', 'minute', 'minutes'].includes(unit)) {
      return Math.round(val * 60_000);
    }
    if (['j', 'jour', 'jours', 'd', 'day', 'days'].includes(unit)) {
      return Math.round(val * 86_400_000);
    }
  }

  return null;
}

function parseEventDateTime(input, { now = new Date(), referenceStart = null } = {}) {
  const baseNow = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  const hasRefStart = referenceStart instanceof Date && Number.isFinite(referenceStart.getTime());
  const anchor = hasRefStart ? referenceStart : baseNow;

  if (input instanceof Date) {
    if (!Number.isFinite(input.getTime())) {
      return { ok: false, error: 'Date/heure invalide.' };
    }
    return toDateResult(new Date(input.getTime()));
  }

  if (typeof input === 'number') {
    const d = parseNumericTimestamp(input);
    if (!d || !Number.isFinite(d.getTime())) {
      return { ok: false, error: 'Timestamp numerique invalide : "' + input + '".' };
    }
    return toDateResult(d);
  }

  const raw = String(input ?? '').trim();
  if (!raw) {
    return { ok: false, error: 'Date/heure manquante.' };
  }

  // 1. Discord timestamp <t:1735689600:F> or pure numeric timestamp
  const discordTsMatch = /^<t:(\d+)(?::[tTdDfFR])?>$/.exec(raw);
  if (discordTsMatch) {
    const sec = Number.parseInt(discordTsMatch[1], 10);
    const d = new Date(sec * 1000);
    if (!Number.isFinite(d.getTime())) {
      return { ok: false, error: 'Timestamp Discord invalide : "' + raw + '".' };
    }
    return toDateResult(d);
  }

  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const num = Number(raw);
    const d = parseNumericTimestamp(num);
    if (!d || !Number.isFinite(d.getTime())) {
      return { ok: false, error: 'Timestamp invalide : "' + raw + '".' };
    }
    return toDateResult(d);
  }

  // 2. ISO 8601 with explicit timezone (Z or +/-HH:MM or +/-HHMM)
  const isoTzMatch =
    /^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})(?::(\d{2})(\.\d{1,3})?)?(Z|([+-])(\d{2}):?(\d{2}))$/i.exec(
      raw
    );
  if (isoTzMatch) {
    const y = Number.parseInt(isoTzMatch[1], 10);
    const m = Number.parseInt(isoTzMatch[2], 10);
    const day = Number.parseInt(isoTzMatch[3], 10);
    const hh = Number.parseInt(isoTzMatch[4], 10);
    const mm = Number.parseInt(isoTzMatch[5], 10);
    const ss = isoTzMatch[6] !== undefined ? Number.parseInt(isoTzMatch[6], 10) : 0;
    const msPart = isoTzMatch[7] || '';
    const checkUtc = new Date(Date.UTC(y, m - 1, day, hh, mm, ss));
    if (
      m < 1 ||
      m > 12 ||
      day < 1 ||
      day > 31 ||
      hh < 0 ||
      hh > 23 ||
      mm < 0 ||
      mm > 59 ||
      ss < 0 ||
      ss > 59 ||
      !Number.isFinite(checkUtc.getTime()) ||
      checkUtc.getUTCFullYear() !== y ||
      checkUtc.getUTCMonth() !== m - 1 ||
      checkUtc.getUTCDate() !== day
    ) {
      return { ok: false, error: 'Date/heure ISO invalide : "' + raw + '".' };
    }
    let normalizedIso =
      `${String(y).padStart(4, '0')}-${pad2(m)}-${pad2(day)}T${pad2(hh)}:${pad2(mm)}:${pad2(ss)}${msPart}`;
    if (isoTzMatch[8].toUpperCase() === 'Z') {
      normalizedIso += 'Z';
    } else {
      const tzSign = isoTzMatch[9];
      const tzH = isoTzMatch[10];
      const tzM = isoTzMatch[11];
      if (Number.parseInt(tzH, 10) > 23 || Number.parseInt(tzM, 10) > 59) {
        return { ok: false, error: 'Fuseau horaire ISO invalide dans "' + raw + '".' };
      }
      normalizedIso += `${tzSign}${tzH}:${tzM}`;
    }
    const parsed = new Date(normalizedIso);
    if (!Number.isFinite(parsed.getTime())) {
      return { ok: false, error: 'Date/heure ISO invalide : "' + raw + '".' };
    }
    return toDateResult(parsed);
  }

  // 3. Local ISO without timezone (YYYY-MM-DD[T ]HH:MM[:SS] or HHhMM)
  const isoLocalMatch =
    /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]+(\d{1,2})(?::(\d{2})|h(\d{2})?)(?::(\d{2}))?)?$/i.exec(
      raw
    );
  if (isoLocalMatch) {
    if (isoLocalMatch[4] === undefined) {
      return {
        ok: false,
        error: 'Il manque l heure dans la date "' + raw + '" (ex: ' + raw + 'T20:00).',
      };
    }
    const tp = parseTimeParts(
      isoLocalMatch[4],
      isoLocalMatch[5],
      isoLocalMatch[6],
      isoLocalMatch[7]
    );
    if (!tp || tp.invalid) {
      return { ok: false, error: 'Heure invalide dans "' + raw + '".' };
    }
    const d = buildValidLocalDate(
      Number.parseInt(isoLocalMatch[1], 10),
      Number.parseInt(isoLocalMatch[2], 10),
      Number.parseInt(isoLocalMatch[3], 10),
      tp.hours,
      tp.minutes,
      tp.seconds
    );
    if (!d) {
      return { ok: false, error: 'Date/heure invalide : "' + raw + '".' };
    }
    return toDateResult(d);
  }

  const norm = normalizeKey(raw).replace(/\s+/g, ' ');

  // 4. Relative duration / time-only shorthand when referenceStart is provided
  if (hasRefStart) {
    const durationDelta = parseDurationRelativeDeltaMs(norm);
    if (durationDelta !== null) {
      if (durationDelta <= 0) {
        return { ok: false, error: 'La duree doit etre superieure a 0.' };
      }
      return toDateResult(new Date(referenceStart.getTime() + durationDelta));
    }

    const timeOnlyMatch =
      /^(?:a\s+)?(\d{1,2})(?::(\d{2})|h(\d{2})?)(?::(\d{2}))?$/.exec(norm);
    if (timeOnlyMatch) {
      const tp = parseTimeParts(
        timeOnlyMatch[1],
        timeOnlyMatch[2],
        timeOnlyMatch[3],
        timeOnlyMatch[4]
      );
      if (!tp || tp.invalid) {
        return { ok: false, error: 'Heure invalide dans "' + raw + '".' };
      }
      const d = buildValidLocalDate(
        referenceStart.getFullYear(),
        referenceStart.getMonth() + 1,
        referenceStart.getDate(),
        tp.hours,
        tp.minutes,
        tp.seconds
      );
      if (!d) {
        return { ok: false, error: 'Heure invalide dans "' + raw + '".' };
      }
      if (d.getTime() <= referenceStart.getTime()) {
        d.setDate(d.getDate() + 1);
      }
      return toDateResult(d);
    }
  }

  // 5. Relative "dans X min/heures/jours" or "in X min/hours/days"
  const dansHmMatch = /^(?:dans|in)\s+(\d+)\s*h\s*(\d{1,2})\s*(?:m(?:in(?:utes?)?)?)?$/.exec(norm);
  if (dansHmMatch) {
    const h = Number.parseInt(dansHmMatch[1], 10);
    const m = Number.parseInt(dansHmMatch[2], 10);
    if (m >= 0 && m < 60 && (h > 0 || m > 0)) {
      return toDateResult(new Date(baseNow.getTime() + (h * 60 + m) * 60_000));
    }
    return { ok: false, error: 'Duree relative invalide : "' + raw + '".' };
  }

  const dansMatch =
    /^(?:dans|in)\s+(\d+(?:[.,]\d+)?)\s*(m|min|mins|minute|minutes|h|heure|heures|hr|hrs|hour|hours|j|jour|jours|d|day|days)$/.exec(
      norm
    );
  if (dansMatch) {
    const val = Number.parseFloat(dansMatch[1].replace(',', '.'));
    const unit = dansMatch[2];
    if (!Number.isFinite(val) || val <= 0) {
      return { ok: false, error: 'Duree relative invalide : "' + raw + '".' };
    }
    let mult = 60_000;
    if (['h', 'heure', 'heures', 'hr', 'hrs', 'hour', 'hours'].includes(unit)) mult = 3_600_000;
    else if (['j', 'jour', 'jours', 'd', 'day', 'days'].includes(unit)) mult = 86_400_000;
    return toDateResult(new Date(baseNow.getTime() + Math.round(val * mult)));
  }

  // 6. Relative day keywords: aujourd'hui / ce soir / demain / apres-demain
  const relDayMatch =
    /^(aujourd\s*hui|ce soir|today|demain|tomorrow|apres[\s-]demain)(?:(?:\s*(?:,|a|at)\s*|\s+)(\d{1,2})(?::(\d{2})|h(\d{2})?)(?::(\d{2}))?)?$/.exec(
      norm
    );
  if (relDayMatch) {
    if (relDayMatch[2] === undefined) {
      return {
        ok: false,
        error: 'Precise l heure pour "' + raw + '" (ex: ' + relDayMatch[1] + ' 20:00).',
      };
    }
    const tp = parseTimeParts(relDayMatch[2], relDayMatch[3], relDayMatch[4], relDayMatch[5]);
    if (!tp || tp.invalid) {
      return { ok: false, error: 'Heure invalide dans "' + raw + '".' };
    }
    let dayOffset = 0;
    if (relDayMatch[1] === 'demain' || relDayMatch[1] === 'tomorrow') dayOffset = 1;
    else if (relDayMatch[1].startsWith('apres')) dayOffset = 2;

    const d = new Date(
      baseNow.getFullYear(),
      baseNow.getMonth(),
      baseNow.getDate() + dayOffset,
      tp.hours,
      tp.minutes,
      tp.seconds,
      0
    );
    return toDateResult(d);
  }

  // 7. Weekday: "(lundi|...|dimanche) [prochain] [a] HH:MM"
  const weekdayMatch =
    /^(?:le\s+)?(lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\s+(prochain|next))?(?:(?:\s*(?:,|a|at)\s*|\s+)(\d{1,2})(?::(\d{2})|h(\d{2})?)(?::(\d{2}))?)?$/.exec(
      norm
    );
  if (weekdayMatch) {
    if (weekdayMatch[3] === undefined) {
      return {
        ok: false,
        error: 'Precise l heure pour "' + raw + '" (ex: ' + weekdayMatch[1] + ' 20:00).',
      };
    }
    const tp = parseTimeParts(weekdayMatch[3], weekdayMatch[4], weekdayMatch[5], weekdayMatch[6]);
    if (!tp || tp.invalid) {
      return { ok: false, error: 'Heure invalide dans "' + raw + '".' };
    }
    const targetDay = WEEKDAY_MAP[weekdayMatch[1]];
    const hasProchain = Boolean(weekdayMatch[2]);
    const diff = (targetDay - baseNow.getDay() + 7) % 7;
    const candidate = new Date(
      baseNow.getFullYear(),
      baseNow.getMonth(),
      baseNow.getDate() + diff,
      tp.hours,
      tp.minutes,
      tp.seconds,
      0
    );
    if ((hasProchain && diff === 0) || candidate.getTime() <= baseNow.getTime()) {
      candidate.setDate(candidate.getDate() + 7);
    }
    return toDateResult(candidate);
  }

  // 8. French numeric DD/MM[/YYYY] [a] HH[:h]MM
  const frNumMatch =
    /^(?:le\s+)?(\d{1,2})[/-](\d{1,2})(?:[/-](\d{4}))?(?:(?:\s*(?:,|a|at)\s*|\s+)(\d{1,2})(?::(\d{2})|h(\d{2})?)(?::(\d{2}))?)?$/.exec(
      norm
    );
  if (frNumMatch) {
    if (frNumMatch[4] === undefined) {
      return {
        ok: false,
        error: 'Il manque l heure dans la date "' + raw + '" (ex: ' + raw + ' 20:00).',
      };
    }
    const tp = parseTimeParts(frNumMatch[4], frNumMatch[5], frNumMatch[6], frNumMatch[7]);
    if (!tp || tp.invalid) {
      return { ok: false, error: 'Heure invalide dans "' + raw + '".' };
    }
    const day = Number.parseInt(frNumMatch[1], 10);
    const month = Number.parseInt(frNumMatch[2], 10);
    const explicitYear = frNumMatch[3] ? Number.parseInt(frNumMatch[3], 10) : null;
    let year = explicitYear ?? baseNow.getFullYear();
    let d = buildValidLocalDate(year, month, day, tp.hours, tp.minutes, tp.seconds);
    if (!d) {
      return { ok: false, error: 'Date invalide : "' + raw + '".' };
    }
    if (explicitYear === null && d.getTime() <= anchor.getTime()) {
      year += 1;
      const nextYearDate = buildValidLocalDate(year, month, day, tp.hours, tp.minutes, tp.seconds);
      if (nextYearDate) d = nextYearDate;
    }
    return toDateResult(d);
  }

  // 9. French month name: [le] DD[er] <mois> [YYYY] [a] HH[:h]MM
  const frMonthMatch =
    /^(?:le\s+)?(\d{1,2})(?:er)?\s+([a-z]+)(?:\s+(\d{4}))?(?:(?:\s*(?:,|a|at)\s*|\s+)(\d{1,2})(?::(\d{2})|h(\d{2})?)(?::(\d{2}))?)?$/.exec(
      norm
    );
  if (frMonthMatch && MONTH_MAP[frMonthMatch[2]] !== undefined) {
    if (frMonthMatch[4] === undefined) {
      return {
        ok: false,
        error: 'Il manque l heure dans la date "' + raw + '" (ex: ' + raw + ' 20:00).',
      };
    }
    const tp = parseTimeParts(frMonthMatch[4], frMonthMatch[5], frMonthMatch[6], frMonthMatch[7]);
    if (!tp || tp.invalid) {
      return { ok: false, error: 'Heure invalide dans "' + raw + '".' };
    }
    const day = Number.parseInt(frMonthMatch[1], 10);
    const month = MONTH_MAP[frMonthMatch[2]];
    const explicitYear = frMonthMatch[3] ? Number.parseInt(frMonthMatch[3], 10) : null;
    let year = explicitYear ?? baseNow.getFullYear();
    let d = buildValidLocalDate(year, month, day, tp.hours, tp.minutes, tp.seconds);
    if (!d) {
      return { ok: false, error: 'Date invalide : "' + raw + '".' };
    }
    if (explicitYear === null && d.getTime() <= anchor.getTime()) {
      year += 1;
      const nextYearDate = buildValidLocalDate(year, month, day, tp.hours, tp.minutes, tp.seconds);
      if (nextYearDate) d = nextYearDate;
    }
    return toDateResult(d);
  }

  return {
    ok: false,
    error:
      'Format de date/heure non reconnu : "' +
      raw +
      '". Utilise par exemple "2026-12-01T20:00", "01/12/2026 20:00" ou "demain 20:00".',
  };
}

function canView(ch, member, guild, canMemberViewChannel) {
  if (typeof canMemberViewChannel !== 'function') return true;
  return Boolean(canMemberViewChannel(ch, member, guild));
}

function findEventChannelByInput(
  guild,
  rawRef,
  member,
  canMemberViewChannel,
  allowedTypes = EVENT_SUPPORTED_CHANNEL_TYPES
) {
  const clean = String(rawRef || '').trim().replace(/^#/, '');
  if (!clean || !guild?.channels?.cache) return { channel: null, wrongType: false, hidden: false };

  const chId = extractSnowflakeId(clean);
  if (chId) {
    const byId = guild.channels.cache.get(chId);
    if (!byId || !canView(byId, member, guild, canMemberViewChannel)) {
      return { channel: null, wrongType: false, hidden: Boolean(byId) };
    }
    if (!allowedTypes.has(byId.type)) {
      return { channel: null, wrongType: true, hidden: false, actualChannel: byId };
    }
    return { channel: byId, wrongType: false, hidden: false };
  }

  const lower = clean.toLowerCase();
  const norm = normalizeKey(clean);
  const visibleAllowed = Array.from(guild.channels.cache.values()).filter(
    (c) => allowedTypes.has(c.type) && canView(c, member, guild, canMemberViewChannel)
  );
  const matched =
    visibleAllowed.find((c) => String(c.name || '').toLowerCase() === lower) ||
    visibleAllowed.find((c) => normalizeKey(c.name) === norm) ||
    null;

  if (matched) {
    return { channel: matched, wrongType: false, hidden: false };
  }

  // Check if a visible channel of a different type exists with that name
  const visibleOther = Array.from(guild.channels.cache.values()).filter(
    (c) => !allowedTypes.has(c.type) && canView(c, member, guild, canMemberViewChannel)
  );
  const otherMatched =
    visibleOther.find((c) => String(c.name || '').toLowerCase() === lower) ||
    visibleOther.find((c) => normalizeKey(c.name) === norm) ||
    null;

  if (otherMatched) {
    return { channel: null, wrongType: true, hidden: false, actualChannel: otherMatched };
  }

  return { channel: null, wrongType: false, hidden: false };
}

function resolveEventLocationInput({
  guild,
  member,
  canMemberViewChannel,
  rawLocation,
  rawChannel,
  rawEntityType,
}) {
  const hasExplicitType =
    rawEntityType !== undefined && rawEntityType !== null && String(rawEntityType).trim() !== '';

  if (hasExplicitType) {
    const typeRes = resolveEventEntityType(rawEntityType);
    if (!typeRes.ok) return typeRes;

    if (typeRes.type === GuildScheduledEventEntityType.External) {
      const cleanLoc = String(rawLocation || '').trim();
      if (!cleanLoc) {
        return {
          ok: false,
          error: 'Il manque le lieu externe ("location") pour un evenement externe.',
        };
      }
      if (cleanLoc.length > MAX_EVENT_LOCATION_LEN) {
        return {
          ok: false,
          error:
            'Le lieu de l evenement depasse ' +
            MAX_EVENT_LOCATION_LEN +
            ' caracteres (' +
            cleanLoc.length +
            ').',
        };
      }
      return {
        ok: true,
        entityType: GuildScheduledEventEntityType.External,
        channel: null,
        channelId: null,
        entityMetadata: { location: cleanLoc },
        displayLocation: cleanLoc,
      };
    }

    const chanRef = String(rawChannel ?? rawLocation ?? '').trim();
    if (!chanRef) {
      return {
        ok: false,
        error:
          'Il manque le salon (' +
          (typeRes.type === GuildScheduledEventEntityType.StageInstance ? 'conference' : 'vocal') +
          ') pour cet evenement.',
      };
    }

    const found = findEventChannelByInput(
      guild,
      chanRef,
      member,
      canMemberViewChannel,
      new Set([typeRes.type])
    );
    if (!found.channel) {
      if (found.wrongType && found.actualChannel) {
        return {
          ok: false,
          error:
            'Le salon #' +
            found.actualChannel.name +
            ' ne correspond pas au type "' +
            typeRes.label +
            '".',
        };
      }
      return {
        ok: false,
        error:
          'Salon ' +
          (typeRes.type === GuildScheduledEventEntityType.StageInstance ? 'de conference' : 'vocal') +
          ' introuvable : ' +
          chanRef,
      };
    }

    return {
      ok: true,
      entityType: typeRes.type,
      channel: found.channel,
      channelId: found.channel.id,
      entityMetadata: null,
      displayLocation: '#' + found.channel.name,
    };
  }

  // Auto-detect without explicit entity_type
  const cleanChannelRef = String(rawChannel ?? '').trim();
  if (cleanChannelRef) {
    const found = findEventChannelByInput(
      guild,
      cleanChannelRef,
      member,
      canMemberViewChannel,
      EVENT_SUPPORTED_CHANNEL_TYPES
    );
    if (!found.channel) {
      if (found.wrongType && found.actualChannel) {
        return {
          ok: false,
          error:
            'Le salon #' +
            found.actualChannel.name +
            ' n est pas un salon vocal ni une conference.',
        };
      }
      return {
        ok: false,
        error: 'Salon vocal ou de conference introuvable : ' + cleanChannelRef,
      };
    }
    const entityType =
      found.channel.type === ChannelType.GuildStageVoice
        ? GuildScheduledEventEntityType.StageInstance
        : GuildScheduledEventEntityType.Voice;
    return {
      ok: true,
      entityType,
      channel: found.channel,
      channelId: found.channel.id,
      entityMetadata: null,
      displayLocation: '#' + found.channel.name,
    };
  }

  const cleanLocation = String(rawLocation ?? '').trim();
  if (!cleanLocation) {
    return {
      ok: false,
      error:
        'Il manque le lieu de l evenement ("location" : lieu externe ou salon vocal/conference).',
    };
  }

  const id = extractSnowflakeId(cleanLocation);
  if (id) {
    const ch = guild?.channels?.cache?.get?.(id);
    if (!ch || !canView(ch, member, guild, canMemberViewChannel)) {
      return {
        ok: false,
        error:
          'Salon introuvable (ID : ' +
          id +
          '). Si tu veux un lieu externe, indique un nom/adresse ou entity_type: "external".',
      };
    }
    if (!EVENT_SUPPORTED_CHANNEL_TYPES.has(ch.type)) {
      return {
        ok: false,
        error:
          'Le salon #' +
          ch.name +
          ' n est pas un salon vocal ni une conference. Utilise un salon vocal/conference ou precise entity_type: "external" pour un lieu externe.',
      };
    }
    const entityType =
      ch.type === ChannelType.GuildStageVoice
        ? GuildScheduledEventEntityType.StageInstance
        : GuildScheduledEventEntityType.Voice;
    return {
      ok: true,
      entityType,
      channel: ch,
      channelId: ch.id,
      entityMetadata: null,
      displayLocation: '#' + ch.name,
    };
  }

  // Non-Snowflake text: check visible Voice/Stage channels first (never leak hidden channels)
  const voiceOrStageMatch = findEventChannelByInput(
    guild,
    cleanLocation,
    member,
    canMemberViewChannel,
    EVENT_SUPPORTED_CHANNEL_TYPES
  );
  if (voiceOrStageMatch.channel) {
    const ch = voiceOrStageMatch.channel;
    const entityType =
      ch.type === ChannelType.GuildStageVoice
        ? GuildScheduledEventEntityType.StageInstance
        : GuildScheduledEventEntityType.Voice;
    return {
      ok: true,
      entityType,
      channel: ch,
      channelId: ch.id,
      entityMetadata: null,
      displayLocation: '#' + ch.name,
    };
  }

  // Otherwise treat as External location
  if (cleanLocation.length > MAX_EVENT_LOCATION_LEN) {
    return {
      ok: false,
      error:
        'Le lieu de l evenement depasse ' +
        MAX_EVENT_LOCATION_LEN +
        ' caracteres (' +
        cleanLocation.length +
        ').',
    };
  }

  return {
    ok: true,
    entityType: GuildScheduledEventEntityType.External,
    channel: null,
    channelId: null,
    entityMetadata: { location: cleanLocation },
    displayLocation: cleanLocation,
  };
}

function toEventsArray(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw.values === 'function') return Array.from(raw.values());
  return [];
}

async function fetchGuildEvents(guild) {
  if (!guild?.scheduledEvents) return [];
  if (typeof guild.scheduledEvents.fetch === 'function') {
    const res = await guild.scheduledEvents.fetch();
    return toEventsArray(res);
  }
  return toEventsArray(guild.scheduledEvents.cache);
}

function canMemberViewEvent(event, member, guild, canMemberViewChannel) {
  if (!event) return false;
  if (!member || typeof canMemberViewChannel !== 'function') return true;
  if (event.channelId) {
    const ch = event.channel || guild?.channels?.cache?.get?.(event.channelId) || null;
    if (ch) {
      return Boolean(canMemberViewChannel(ch, member, guild));
    }
  }
  return true;
}

function findGuildEvent(
  events,
  query,
  { guild = null, member = null, canMemberViewChannel = null } = {}
) {
  const clean = String(query || '').trim();
  const visible = toEventsArray(events).filter((ev) =>
    canMemberViewEvent(ev, member, guild, canMemberViewChannel)
  );
  if (!clean) return { found: null, ambiguous: false, matches: [] };

  const id = extractSnowflakeId(clean);
  if (id) {
    const byId = visible.find((ev) => String(ev.id || '') === id) || null;
    return { found: byId, ambiguous: false, matches: byId ? [byId] : [] };
  }

  const exactId = visible.find((ev) => String(ev.id || '') === clean);
  if (exactId) {
    return { found: exactId, ambiguous: false, matches: [exactId] };
  }

  const lower = clean.toLowerCase();
  const exactCase = visible.filter((ev) => String(ev.name || '').toLowerCase() === lower);
  if (exactCase.length === 1) {
    return { found: exactCase[0], ambiguous: false, matches: exactCase };
  }
  if (exactCase.length > 1) {
    return { found: null, ambiguous: true, matches: exactCase };
  }

  const norm = normalizeKey(clean);
  const exactNorm = visible.filter((ev) => normalizeKey(ev.name) === norm);
  if (exactNorm.length === 1) {
    return { found: exactNorm[0], ambiguous: false, matches: exactNorm };
  }
  if (exactNorm.length > 1) {
    return { found: null, ambiguous: true, matches: exactNorm };
  }

  const partial = visible.filter((ev) => normalizeKey(ev.name).includes(norm));
  if (partial.length === 1) {
    return { found: partial[0], ambiguous: false, matches: partial };
  }
  if (partial.length > 1) {
    return { found: null, ambiguous: true, matches: partial };
  }

  return { found: null, ambiguous: false, matches: [] };
}

function getEventStartMs(event) {
  if (!event) return null;
  if (typeof event.scheduledStartTimestamp === 'number' && Number.isFinite(event.scheduledStartTimestamp)) {
    return event.scheduledStartTimestamp;
  }
  if (event.scheduledStartAt instanceof Date && Number.isFinite(event.scheduledStartAt.getTime())) {
    return event.scheduledStartAt.getTime();
  }
  if (event.scheduledStartTime) {
    const ms = new Date(event.scheduledStartTime).getTime();
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function getEventEndMs(event) {
  if (!event) return null;
  if (typeof event.scheduledEndTimestamp === 'number' && Number.isFinite(event.scheduledEndTimestamp)) {
    return event.scheduledEndTimestamp;
  }
  if (event.scheduledEndAt instanceof Date && Number.isFinite(event.scheduledEndAt.getTime())) {
    return event.scheduledEndAt.getTime();
  }
  if (event.scheduledEndTime) {
    const ms = new Date(event.scheduledEndTime).getTime();
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function serializeEventSnapshot(event, guild = null) {
  if (!event) return null;
  const entityType = event.entityType ?? event.entity_type ?? null;
  const channelId =
    entityType === GuildScheduledEventEntityType.External
      ? null
      : event.channelId ?? event.channel?.id ?? null;
  const location =
    entityType === GuildScheduledEventEntityType.External
      ? event.entityMetadata?.location ?? null
      : null;

  return {
    id: event.id ?? null,
    name: event.name ?? '',
    description: event.description ?? null,
    entityType,
    channelId,
    entityMetadata: location ? { location } : null,
    privacyLevel: event.privacyLevel ?? GuildScheduledEventPrivacyLevel.GuildOnly,
    scheduledStartTimestamp: getEventStartMs(event),
    scheduledEndTimestamp: getEventEndMs(event),
    status: event.status ?? GuildScheduledEventStatus.Scheduled,
    channelName:
      channelId && guild?.channels?.cache?.get?.(channelId)?.name
        ? guild.channels.cache.get(channelId).name
        : event.channel?.name || null,
  };
}

function formatEventLocationDisplay(event, guild = null) {
  if (!event) return '—';
  const entityType = event.entityType ?? event.entity_type;
  if (entityType === GuildScheduledEventEntityType.External) {
    return event.entityMetadata?.location || 'Externe';
  }
  const ch =
    event.channel ||
    (event.channelId && guild?.channels?.cache?.get?.(event.channelId)) ||
    null;
  if (ch?.name) return '#' + ch.name;
  if (event.channelId) return event.channelId;
  return '—';
}

function formatEventsSummary(guild, events, { member = null, canMemberViewChannel = null } = {}) {
  const guildName = guild?.name || 'serveur';
  const visible = toEventsArray(events).filter((ev) =>
    canMemberViewEvent(ev, member, guild, canMemberViewChannel)
  );
  if (visible.length === 0) {
    return 'Evenements planifies du serveur "' + guildName + '" :\n(aucun)';
  }

  const lines = visible.map((ev) => {
    const startMs = getEventStartMs(ev);
    const endMs = getEventEndMs(ev);
    const loc = formatEventLocationDisplay(ev, guild);
    const typeLabel = getEventEntityTypeLabel(ev.entityType ?? ev.entity_type);
    const statusLabel = getEventStatusLabel(ev.status);
    const parts = [
      '- "' + (ev.name || '?') + '" (id: ' + (ev.id || '?') + ', statut: ' + statusLabel + ')',
      '  Lieu (' + typeLabel + ') : ' + loc,
      '  Debut : ' + formatEventDateDisplay(startMs),
    ];
    if (endMs !== null) {
      parts.push('  Fin : ' + formatEventDateDisplay(endMs));
    }
    if (typeof ev.userCount === 'number') {
      parts.push('  Interesses : ' + ev.userCount);
    }
    if (ev.description) {
      parts.push('  Description : ' + String(ev.description).replace(/\r?\n/g, ' '));
    }
    return parts.join('\n');
  });

  return 'Evenements planifies du serveur "' + guildName + '" (' + visible.length + ') :\n' + lines.join('\n');
}

async function findScheduledEventReferences(guild, { channelId = null } = {}) {
  if (!guild?.scheduledEvents || !channelId) return [];
  try {
    const events = await fetchGuildEvents(guild);
    const refs = [];
    for (const ev of events) {
      const status = ev.status ?? GuildScheduledEventStatus.Scheduled;
      if (
        status !== GuildScheduledEventStatus.Scheduled &&
        status !== GuildScheduledEventStatus.Active
      ) {
        continue;
      }
      if (String(ev.channelId || '') === String(channelId)) {
        refs.push('Evenement planifie "' + (ev.name || ev.id) + '" (' + ev.id + ')');
      }
    }
    return refs;
  } catch {
    return [];
  }
}

module.exports = {
  MAX_EVENT_NAME_LEN,
  MAX_EVENT_DESC_LEN,
  MAX_EVENT_LOCATION_LEN,
  MAX_FUTURE_HORIZON_MS,
  EVENT_SUPPORTED_CHANNEL_TYPES,
  EVENT_ENTITY_TYPE_LABELS,
  EVENT_STATUS_LABELS,
  resolveEventEntityType,
  getEventEntityTypeLabel,
  getEventEntityTypeKey,
  getEventStatusLabel,
  extractEventTitleArg,
  extractEventRefArg,
  extractEventStartArg,
  extractEventEndArg,
  extractEventEntityTypeArg,
  formatLocalIsoWithOffset,
  formatCurrentDateTimeContext,
  formatEventDateDisplay,
  buildValidLocalDate,
  parseEventDateTime,
  findEventChannelByInput,
  resolveEventLocationInput,
  fetchGuildEvents,
  canMemberViewEvent,
  findGuildEvent,
  getEventStartMs,
  getEventEndMs,
  serializeEventSnapshot,
  formatEventLocationDisplay,
  formatEventsSummary,
  findScheduledEventReferences,
};
