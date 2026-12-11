"""Protected local receipt directory and exclusive publication for package maintenance."""
import os
import stat
import sys


def require(value):
    if not value:
        raise ValueError('protected-storage-unavailable')


def checked_root(root):
    require(root.is_absolute() and not any(p.is_symlink() or p.is_junction() for p in [root, *root.parents]))
    if not root.exists():
        return None
    require(root.is_dir() and root.resolve() == root)
    info = root.stat()
    if sys.platform == 'linux':
        require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o700)
    elif sys.platform == 'win32':
        windows_check(root)
    else:
        raise ValueError('unsupported-host')
    return (info.st_dev, info.st_ino)


def windows_check(path):
    import win32api
    import win32con
    import win32file
    import win32security as security
    token = security.OpenProcessToken(win32api.GetCurrentProcess(), win32con.TOKEN_QUERY)
    try:
        user = security.GetTokenInformation(token, security.TokenUser)[0]
    finally:
        token.Close()
    attrs = win32file.GetFileAttributes(str(path))
    require(not attrs & win32con.FILE_ATTRIBUTE_REPARSE_POINT)
    handle = win32file.CreateFile(str(path), win32con.READ_CONTROL, win32con.FILE_SHARE_READ | win32con.FILE_SHARE_WRITE,
                                 None, win32con.OPEN_EXISTING,
                                 win32file.FILE_FLAG_OPEN_REPARSE_POINT | win32con.FILE_FLAG_BACKUP_SEMANTICS, None)
    try:
        sd = security.GetSecurityInfo(handle, security.SE_FILE_OBJECT,
                                      security.OWNER_SECURITY_INFORMATION | security.DACL_SECURITY_INFORMATION)
        acl = sd.GetSecurityDescriptorDacl()
        require(sd.GetSecurityDescriptorOwner() == user and acl is not None)
        permitted = {security.ConvertSidToStringSid(user), 'S-1-5-18', 'S-1-5-32-544'}
        for index in range(acl.GetAceCount()):
            ace = acl.GetAce(index)
            require(ace[0][0] in (security.ACCESS_ALLOWED_ACE_TYPE, security.ACCESS_DENIED_ACE_TYPE))
            if ace[0][0] == security.ACCESS_ALLOWED_ACE_TYPE and ace[1]:
                require(security.ConvertSidToStringSid(ace[2]) in permitted)
    finally:
        handle.Close()


def exclusive(path, *, write_through=False, shared_read=False):
    if sys.platform != 'win32':
        return os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), 'wb')
    import msvcrt
    import ntsecuritycon
    import pywintypes
    import win32api
    import win32con
    import win32file
    import win32security as security
    token = security.OpenProcessToken(win32api.GetCurrentProcess(), win32con.TOKEN_QUERY)
    try:
        user = security.GetTokenInformation(token, security.TokenUser)[0]
    finally:
        token.Close()
    acl = security.ACL()
    acl.AddAccessAllowedAce(security.ACL_REVISION, ntsecuritycon.FILE_ALL_ACCESS, user)
    sd = security.SECURITY_DESCRIPTOR()
    sd.SetSecurityDescriptorOwner(user, False)
    sd.SetSecurityDescriptorDacl(True, acl, False)
    sd.SetSecurityDescriptorControl(security.SE_DACL_PROTECTED, security.SE_DACL_PROTECTED)
    attributes = pywintypes.SECURITY_ATTRIBUTES()
    attributes.SECURITY_DESCRIPTOR = sd
    flags = win32file.FILE_FLAG_OPEN_REPARSE_POINT
    if write_through:
        flags |= win32file.FILE_FLAG_WRITE_THROUGH
    handle = win32file.CreateFile(str(path), win32con.GENERIC_WRITE,
                                 win32con.FILE_SHARE_READ | win32con.FILE_SHARE_WRITE if shared_read else 0,
                                 attributes, win32con.CREATE_NEW,
                                 flags, None)
    return os.fdopen(msvcrt.open_osfhandle(handle.Detach(), os.O_WRONLY | os.O_BINARY), 'wb')
