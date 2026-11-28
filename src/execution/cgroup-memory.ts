/** Conservative cgroup-v2 availability estimate; allocation/headroom limits stay unchanged.
 * https://www.kernel.org/doc/html/latest/admin-guide/cgroup-v2.html#memory
 * Clean unmapped file pages on either file LRU can be reclaimed. Mapped, dirty,
 * writeback, swap-backed and unevictable pages must remain charged.
 */
export function availableCgroupMemory(capacity: number, current: number, statistics: string | undefined): number {
  if (!Number.isFinite(capacity) || !Number.isFinite(current) || capacity < 0 || current < 0) return 0;
  const counter = (key: string) => {
    const match = new RegExp(`^${key}\\s+(\\d+)$`, "m").exec(statistics ?? "");
    const value = match ? Number(match[1]) : 0;
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  };
  const filePages = Math.min(current, Math.max(0, counter("file") - counter("shmem")));
  const fileLru = counter("inactive_file") + counter("active_file");
  const reclaimable = Math.max(0, Math.min(filePages, fileLru)
    - counter("file_mapped") - counter("file_dirty") - counter("file_writeback") - counter("unevictable"));
  return Math.min(capacity, Math.max(0, capacity - Math.max(0, current - reclaimable)));
}
