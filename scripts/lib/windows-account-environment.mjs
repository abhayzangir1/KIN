const accountVariables = new Set([
  'ALLUSERSPROFILE', 'APPDATA', 'COMSPEC', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA',
  'PROGRAMDATA', 'PUBLIC', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'TMP', 'USERDOMAIN',
  'USERDOMAIN_ROAMINGPROFILE', 'USERNAME', 'USERPROFILE', 'WINDIR',
]);

/** Keep Windows account and system discovery available while KIN uses a disposable profile. */
export function windowsAccountEnvironment(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => accountVariables.has(key.toUpperCase())));
}
