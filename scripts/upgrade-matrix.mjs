// The reviewed host list is ordered from oldest to newest.
export function upgradeMatrix(hosts) {
  return hosts.flatMap((from, index) => hosts.slice(index + 1).flatMap(to =>
    ['jsonl', 'sqlite'].map(persistence => ({ from, to, persistence }))));
}

export function completeMatrix(hosts, results, upgrades, sha256) {
  const expected = upgradeMatrix(hosts);
  const passed = row => row.status === 'passed' && row.sha256 === sha256;
  return hosts.length > 0 && new Set(hosts).size === hosts.length &&
    results.length === hosts.length && results.every(passed) &&
    hosts.every(version => results.some(row => row.version === version)) &&
    upgrades.length === expected.length && upgrades.every(passed) &&
    expected.every(({ from, to, persistence }) => upgrades.some(row =>
      row.from === from && row.to === to && row.persistence === persistence));
}
