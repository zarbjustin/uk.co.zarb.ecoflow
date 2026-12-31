"""Optional single-slot recovery for a future, independently pinned observer.

This module has no client, credentials, command execution or installation path.
The caller verifies the live build and original signed-off run identity under
the lock, reads the last durable sample and supplies a synchronous, read-only
collector which must persist its own sample. Claims are never observations.
"""
import fcntl
import os
import re
import stat
from pathlib import Path


def _integer(n):
    return type(n) is int and 0 <= n < 2**53


def next_slot(state, expected, now):
    """Keep original deadlines, never backfill, never start a new study."""
    if not isinstance(expected, str) or not re.fullmatch('[0-9a-f]{64}', expected):
        raise ValueError('missing pin')
    if (state.get('pin') != expected or state.get('version') != '2.20.6'
            or state.get('verified') is not True or state.get('closed') is not False):
        return 'hold'
    start, slot, at = (state.get(k) for k in ('start', 'last_slot', 'last_at'))
    if (not all(_integer(n) for n in (start, slot, at, now)) or not 0 < start <= at <= now
            or slot > 2880 or (at-start)//60000 != slot or (slot == 0 and at != start)):
        return 'hold'
    current, offset = divmod(now-start, 60000)
    if slot == 2880 or current > 2880 or (current == 2880 and offset >= 30000):
        return 'ended'
    if current <= slot or offset >= 30000:
        return 'wait'
    return current


def collect_due(root, expected, state, clock, observe):
    """Run one callback at most once for an eligible slot in a private run."""
    root = Path(root)
    meta = root.lstat()
    if not stat.S_ISDIR(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_mode & 0o077:
        raise PermissionError('private run required')
    fd = os.open(root / 'lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        s = os.fstat(fd)
        if (not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or s.st_uid != os.getuid()
                or s.st_mode & 0o077):
            raise PermissionError('unsafe lock')
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 'busy'
        checkpoint = state()
        slot = next_slot(checkpoint, expected, clock())
        if type(slot) is not int:
            return slot
        # Persist an exclusive claim before any read. A crashed read costs
        # one missed minute rather than a duplicate or an invented sample.
        try:
            claim = os.open(root / ('claim-%04d' % slot),
                            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        except FileExistsError:
            return 'claimed'
        try:
            os.fsync(claim)
        finally:
            os.close(claim)
        directory = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
        if next_slot(state(), expected, clock()) != slot:
            return 'hold'
        observe(slot)
        return 'attempted'
    finally:
        os.close(fd)
