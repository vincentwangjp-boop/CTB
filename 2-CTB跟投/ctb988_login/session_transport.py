"""Validate the actual client identity saved alongside a same-origin session."""
import re
from urllib.parse import urlsplit


def _same_origin(a, b):
    if a == b:
        return True
    try:
        pa, pb = urlsplit(a), urlsplit(b)
        if pa.scheme != pb.scheme or (pa.port or None) != (pb.port or None):
            return False
        ha = (pa.hostname or '').lower().lstrip('.')
        hb = (pb.hostname or '').lower().lstrip('.')
        ha = ha[4:] if ha.startswith('www.') else ha
        hb = hb[4:] if hb.startswith('www.') else hb
        return bool(ha and ha == hb and ha in {'ctbwp.com', 'ctb988.com', 'ctb288.net'})
    except Exception:
        return False


def session_user_agent(state, base_url):
    try:
        parts = urlsplit(base_url)
        origin = f'{parts.scheme}://{parts.netloc}'
        profile = state.get('ctb988Transport', {})
        agent = profile.get('userAgent')
        if _same_origin(profile.get('origin') or '', origin) and isinstance(agent, str) and re.fullmatch(r'[\x20-\x7e]{20,512}', agent):
            return agent
    except (AttributeError, TypeError, ValueError):
        pass
    return None


def save_session_identity(state, origin, user_agent):
    profile = {'origin': origin, 'userAgent': user_agent}
    if session_user_agent({'ctb988Transport': profile}, origin):
        state['ctb988Transport'] = profile
    return state
