/**
 * Windows DACL protection for a credential file or directory.
 *
 * Sets a protected DACL (`D:P`) with one full-control ACE for the current
 * user, marked object-inherit/container-inherit (`OICI`) so new files in a
 * protected directory and child objects inherit the same owner-only access.
 * The SDDL shape follows the DSH hardened credential-store semantics and the
 * legacy `@i-harness/fs` helper.
 *
 * koffi is loaded dynamically inside the win32 branch only: POSIX hosts never
 * import the native binding for ordinary atomic writes. Every Win32 failure is
 * converted into an error; the operation never silently succeeds without
 * applying the requested protection. All allocated native buffers and handles
 * are released in `finally`.
 */
const SDDL_REVISION_1 = 1
const TOKEN_QUERY = 0x0008
const TOKEN_USER_INFORMATION_CLASS = 1
const DACL_SECURITY_INFORMATION = 0x00000004
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000

type NativePointer = unknown

function win32Error(action: string, code?: number): Error {
  return new Error(code === undefined ? `Cannot protect path: ${action} failed` : `Cannot protect path: ${action} failed (Win32 ${code})`)
}

/**
 * Restrict a Windows file or directory to the current user with a protected
 * DACL: `D:P(A;OICI;FA;;;SID)`.
 *
 * Rejects explicitly on non-win32 hosts. On win32, a missing path, an
 * unavailable koffi binding or any failing Win32 call rejects; there is no
 * best-effort fallback inside this function. Callers that need legacy
 * best-effort credential-save semantics decide how to report the rejection.
 */
export async function protectWindowsPath(path: string): Promise<void> {
  if (process.platform !== "win32") throw new Error("Windows path protection is win32-only")
  if (typeof path !== "string" || path.length === 0) throw new TypeError("protectWindowsPath requires a non-empty path")
  if (path.includes("\0")) throw new TypeError("protectWindowsPath path must not contain NUL")

  const { default: koffi } = await import("koffi")
  let kernel: ReturnType<typeof koffi.load>
  let advapi: ReturnType<typeof koffi.load>
  try {
    kernel = koffi.load("kernel32.dll")
    advapi = koffi.load("advapi32.dll")
  } catch (error) {
    throw new Error(`Cannot protect path: native library load failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const ptr = koffi.pointer("void")
  const current = kernel.func("__stdcall", "GetCurrentProcess", ptr, [])
  const close = kernel.func("__stdcall", "CloseHandle", "int", [ptr])
  const free = kernel.func("__stdcall", "LocalFree", ptr, [ptr])
  const lastError = kernel.func("__stdcall", "GetLastError", "uint32", [])
  const open = advapi.func("__stdcall", "OpenProcessToken", "int", [ptr, "uint32", koffi.out(koffi.pointer(ptr))])
  const info = advapi.func("__stdcall", "GetTokenInformation", "int", [ptr, "int", ptr, "uint32", koffi.out(koffi.pointer("uint32"))])
  const sidString = advapi.func("__stdcall", "ConvertSidToStringSidW", "int", [ptr, koffi.out(koffi.pointer(ptr))])
  const descriptor = advapi.func("__stdcall", "ConvertStringSecurityDescriptorToSecurityDescriptorW", "int", [
    "str16",
    "uint32",
    koffi.out(koffi.pointer(ptr)),
    ptr,
  ])
  const setSecurity = advapi.func("__stdcall", "SetFileSecurityW", "int", ["str16", "uint32", ptr])

  const token: NativePointer[] = [null]
  const sid: NativePointer[] = [null]
  const sd: NativePointer[] = [null]
  try {
    if (!open(current(), TOKEN_QUERY, token)) throw win32Error("OpenProcessToken", Number(lastError()))
    const size = [0]
    // First call obtains the required buffer length; ERROR_INSUFFICIENT_BUFFER is expected here.
    info(token[0], TOKEN_USER_INFORMATION_CLASS, null, 0, size)
    const required = size[0]
    if (required === undefined || !Number.isInteger(required) || required <= 0) {
      throw win32Error("GetTokenInformation(size)", Number(lastError()))
    }
    const data = Buffer.alloc(required)
    if (!info(token[0], TOKEN_USER_INFORMATION_CLASS, data, data.length, size)) {
      throw win32Error("GetTokenInformation", Number(lastError()))
    }
    const userSid = koffi.decode(data, ptr)
    if (!sidString(userSid, sid)) throw win32Error("ConvertSidToStringSidW", Number(lastError()))
    const user = koffi.decode(sid[0], "char16", -1) as string
    if (typeof user !== "string" || !/^S-\d+(?:-\d+)+$/.test(user)) throw win32Error("decode current user SID")
    // Protected DACL, exactly the current user; OI/CI propagate to temporary files and directory children.
    if (!descriptor(`D:P(A;OICI;FA;;;${user})`, SDDL_REVISION_1, sd, null)) {
      throw win32Error("ConvertStringSecurityDescriptorToSecurityDescriptorW", Number(lastError()))
    }
    if (!setSecurity(path, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, sd[0])) {
      throw win32Error("SetFileSecurityW", Number(lastError()))
    }
  } finally {
    // LocalFree takes the SID string and the security descriptor; CloseHandle releases the token.
    if (sd[0]) {
      try { free(sd[0]) } catch { /* preserve the primary failure */ }
    }
    if (sid[0]) {
      try { free(sid[0]) } catch { /* preserve the primary failure */ }
    }
    if (token[0]) {
      try { close(token[0]) } catch { /* preserve the primary failure */ }
    }
  }
}
