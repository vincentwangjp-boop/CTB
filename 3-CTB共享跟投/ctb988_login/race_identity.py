"""Pure market/track identity helpers. No country-to-market guessing."""
import re
import unicodedata


def market_type(value):
    text = str(value or '').strip().upper()
    return text if text == '3S' or re.fullmatch(r'[1-9]\d{0,5}H', text) else ''


def is_overseas(value):
    return bool(market_type(value)) and market_type(value) not in ('3H', '3S')


def venue_key(value, race_type):
    text = unicodedata.normalize('NFKC', str(value or '')).strip()
    for pattern, key in ((r'跑马地|跑馬地|快活谷|Happy Valley|\bHV\b', 'HV'),
                         (r'沙田|Sha Tin|\bST\b', 'ST'), (r'克兰芝|克蘭芝|Kranji', 'KR')):
        if re.search(pattern, text, re.I):
            return key
    if not is_overseas(race_type):
        return ''
    track = text.split('/')[-1].strip()
    if not track or track.lower() in ('unknown', 'undefined', 'null', '海外', '香港', 'hk', 'sg', '不详', '未知'):
        return ''
    if not track[0].isalpha() or len(track) > 80 or any(not (c.isalpha() or unicodedata.category(c).startswith('M') or c in " .'-") for c in track):
        return ''
    return ' '.join(track.lower().split())


def overseas_header_venue(parts, race_type):
    """Read the track next to a dated heading; never inherit a domestic venue.

    Handles a dated location line or a location followed by a separate date
    element. Missing/ambiguous layouts stay unavailable until a sample exists.
    """
    if not is_overseas(race_type):
        return ''
    date_pattern = r'\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|\b\d{4}-\d{1,2}-\d{1,2}\b|\b\d{1,2}-\d{1,2}-\d{4}\b'
    candidates = set()
    for i, part in enumerate(parts):
        match = re.search(date_pattern, part)
        if not match:
            continue
        label = part[:match.start()].strip()
        if not label and i:
            label = parts[i - 1].strip()
        label = re.sub(r'^(?:香港\s*(?:[（(]海外[）)]|海外)?\s*(?:HK\s*)?(?:赔率|賠率)?)\s*', '', label)
        label = label.split('/')[-1].strip()
        if venue_key(label, race_type) and not re.search(r'赔率|賠率|未结算|未結算|独赢|獨贏|预测|預測', label):
            candidates.add(label)
    return next(iter(candidates)) if len(candidates) == 1 else ''
