/**
 * PostgreSQL ships with settings sized for a machine with almost no memory
 * (128 MB of shared buffers, whatever the server has). ShipNode starts the
 * postgres() accessory with settings computed from the server it lands on.
 *
 * The numbers are read on the server when the container is started, so the
 * same config gives a small server small settings and a large one large ones.
 *
 * - `shared`: apps run on the same server; PostgreSQL plans for half its memory.
 * - `dedicated`: nothing else runs there; PostgreSQL plans for all of it.
 */
export type PostgresTuningMode = 'shared' | 'dedicated';

export interface PostgresTuning {
  /** Shell that sets the variables the other parts use. Ends with `; `. */
  readonly preamble: string;
  /** `docker run` options, placed before the image. */
  readonly dockerArgs: string;
  /** PostgreSQL server options, placed after the image. */
  readonly serverArgs: string;
  /** Added to the container's spec, so a resized server gets new settings. */
  readonly specSuffix: string;
}

const MEMORY_SHARE: Record<PostgresTuningMode, number> = { shared: 50, dedicated: 100 };

/** The connection limit the work_mem figure is computed for (PostgreSQL's default). */
const MAX_CONNECTIONS = 100;

/**
 * `major` is the PostgreSQL major version when the image tag says it. Settings
 * that only newer servers accept are left out when it is unknown.
 */
export function postgresTuning(mode: PostgresTuningMode, major?: number): PostgresTuning {
  const share = MEMORY_SHARE[mode];
  // Every value has a floor at PostgreSQL's own default, so a very small
  // server is never given less than it would get without tuning.
  const preamble = [
    `pg_mem=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)`,
    `pg_cores=$(nproc)`,
    `pg_budget=$((pg_mem * ${share} / 100))`,
    `pg_sb=$((pg_budget / 4)); [ "$pg_sb" -ge 128 ] || pg_sb=128`,
    `pg_ecs=$((pg_budget * 3 / 4)); [ "$pg_ecs" -ge 512 ] || pg_ecs=512`,
    `pg_mwm=$((pg_budget / 16)); [ "$pg_mwm" -ge 64 ] || pg_mwm=64; [ "$pg_mwm" -le 2048 ] || pg_mwm=2048`,
    `pg_wm=$(((pg_budget - pg_sb) / ${MAX_CONNECTIONS * 3})); [ "$pg_wm" -ge 4 ] || pg_wm=4; [ "$pg_wm" -le 64 ] || pg_wm=64`,
    `pg_par=$((pg_cores / 2)); [ "$pg_par" -ge 2 ] || pg_par=2; [ "$pg_par" -le 4 ] || pg_par=4`,
    `pg_workers=$pg_cores; [ "$pg_workers" -ge 8 ] || pg_workers=8`,
    `pg_shm=$((pg_budget / 8)); [ "$pg_shm" -ge 64 ] || pg_shm=64`,
    // Room for write-ahead log between checkpoints: half the budget, 2 to 16 GB of disk.
    `pg_wal=$((pg_budget / 2)); [ "$pg_wal" -ge 2048 ] || pg_wal=2048; [ "$pg_wal" -le 16384 ] || pg_wal=16384`,
    `pg_wb=$((pg_sb / 32)); [ "$pg_wb" -ge 16 ] || pg_wb=16; [ "$pg_wb" -le 64 ] || pg_wb=64`,
  ].join('; ');

  const settings = [
    'shared_buffers=${pg_sb}MB',
    'effective_cache_size=${pg_ecs}MB',
    'maintenance_work_mem=${pg_mwm}MB',
    'work_mem=${pg_wm}MB',
    // Cloud servers have SSD or NVMe disks; the defaults assume a spinning disk.
    'random_page_cost=1.1',
    'effective_io_concurrency=200',
    // Checkpoints by the clock, not forced by write volume: a forced one
    // makes every write after it log whole pages again. See ADR-0034.
    'min_wal_size=$((pg_wal / 4))MB',
    'max_wal_size=${pg_wal}MB',
    'checkpoint_timeout=15min',
    // lz4 needs PostgreSQL 15; older servers compress with their built-in method.
    `wal_compression=${major !== undefined && major >= 15 ? 'lz4' : 'on'}`,
    'wal_buffers=${pg_wb}MB',
    // Write dirty pages in the background, so queries rarely have to.
    'bgwriter_delay=50ms',
    'bgwriter_lru_maxpages=400',
    // Compiling a query costs more than it saves on the short queries apps run.
    'jit=off',
    // Clean up after 5% of a table changed, not 20%, and do it faster.
    'autovacuum_vacuum_scale_factor=0.05',
    'autovacuum_analyze_scale_factor=0.02',
    'autovacuum_vacuum_cost_limit=2000',
    // What `shipnode accessory queries` reads.
    'shared_preload_libraries=pg_stat_statements',
    'track_io_timing=on',
    'max_worker_processes=${pg_workers}',
    'max_parallel_workers=${pg_workers}',
    'max_parallel_workers_per_gather=${pg_par}',
    'max_parallel_maintenance_workers=${pg_par}',
  ];

  return {
    preamble: `${preamble}; `,
    // Parallel queries share memory through /dev/shm, which Docker caps at 64 MB.
    dockerArgs: '--shm-size "${pg_shm}m"',
    serverArgs: settings.map((setting) => `-c "${setting}"`).join(' '),
    specSuffix: `-${mode}-\${pg_mem}-\${pg_cores}`,
  };
}
