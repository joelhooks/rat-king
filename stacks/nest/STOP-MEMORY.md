# Give celld room to stop and alarm on anonymous memory

The backup logs memory before stopping celld. It never refuses a stop because of memory. The snapshot still requires a clean shutdown of both writers.

## Evidence and limits

The incident's three systemd lifetime memory peaks were 3.4G, 3.1G and 4.5G. The last run hit celld's own 4.5 GiB cgroup cap two seconds after its stop began. The successful fresh-process retry reached 3.3G in a five-minute process lifetime. These are lifetime peaks, not steady-state measurements. They do not quantify the shutdown delta.

The owner's kernel evidence identified about 4.62 GB of anonymous RSS and only 3 MB of file RSS at the kill. This was real anonymous demand, not just file cache charged to the unit. A later cgroup sample had about 0.81 GB anonymous memory and 0.63 GB file cache in celld. Storage had about 1.44 GB anonymous memory and a 3.91 GB lifetime charged peak. The original 8 GiB slice had little room for coincident service peaks and the backup worker.

The affected process adopted generations 2 through 17. Its journal records every previous generation, 1 through 16, freed before the failed stop. The pinned source, `ce4f4dc3514cd5cce209a77bebafdae8d69afdcc`, retires the previous generation in `crates/celld/runtime.rs::adopt`; `watch_generation` removes it once its pools drain. Persistent old generations are not supported as this incident's cause.

Upstream issues [275](https://github.com/denoland/celld/issues/275) and [289](https://github.com/denoland/celld/issues/289) describe genuine background-work/request retirement leaks on v0.6.2. They explain what to look for, not what happened here. The published v0.6.1–v0.6.3 release notes do not claim a fix for this stop OOM.

The failed stop's journal shows concurrent `ltx_handoff_snapshot` publications and eviction durability barriers. The pinned `crates/celld/ltx_repl.rs::prepare_handoff_snapshot` builds each eligible full snapshot into a `Vec`, keeps it for publication retries, and passes its bytes into `publish_handoff_snapshot`. That establishes a shutdown allocation mechanism, not its total contribution to the kill. Whether anonymous memory climbs during normal service or spikes mainly at shutdown remains open.

Existing `BACKUP_MEMORY` lines describe the backup worker's cgroup, not celld. They cannot establish celld's pre-stop charge. The private health-history and deploy-receipt files were unavailable in the investigation checkout. No isolated celld workload reproduction was run. No live units were changed by this work.

## Limits and arithmetic

`fleetMemoryLimits` in `stop-memory.ts` supplies the fleet declarations:

- Celld: `MemoryHigh=16G` and `MemoryMax=18G` by default in fleet. The host operator observed a peak around 9.8 GB during the worst reconnect storm. Load shedding should reduce that peak; the budget does not depend on it. On Dec 18 celld crashed with SIGSEGV twice, each time just as it reached its hard cap: at 9:45 AM PT with a 6.3G peak under a 6G cap, and at 11:16 AM PT with a 7G peak under a 7G cap. Most of that charge was reclaimable file cache; at 12:10 PM celld held 0.81G anonymous memory and 5.35G inactive file cache. Cache grows to whatever cap is set, so a larger cap only delays the next hard hit. The high mark starts reclaim early, on mostly cheap file cache, so celld should rarely reach its hard cap, where both SIGSEGVs happened. A runtime `MemoryHigh=6G` at 12:12 PM reclaimed 0.4G of cache at once, with 62 `high` events and memory pressure at 0.00. SeaweedFS previously ran with its high mark 1G under its hard cap. The 4.62 GB anonymous kill sample is about 4.30 GiB. A cgroup cap also covers file and kernel memory, so the difference is not all free application headroom. A 6G cap was too tight: from the Dec 18 7:23 AM PT deploy, celld sat at 5.5 GiB, logged 619 `memory.max` events, and evicted and restored the same cells about every two minutes. Isolate startups went from 2–6 an hour to 815 an hour, and each cycle's handoff snapshot and clone burned about 170 SeaweedFS volumes an hour. An 8G runtime override at 9:26 AM brought startups down to 23 per five minutes, new volumes to 7 per ten minutes, and `memory.max` events to flat within eleven minutes.
- Storage: `MemoryHigh=12G`, `MemoryMax=14G`. At 10G the fleet observed throttling and stalled durability writes. The host operator estimates a working set around 2 GB, with the remaining file cache reclaimable at the high mark. A cold restart with reconnecting readers exhausted the old 7.5 GiB cap. The reported peak was 6.8 GiB, with about 2.5 GiB anonymous and most of the rest file cache. Start reclaim above the old hard cap and allow another 2 GiB for bursts. A previous 4 GiB high mark caused twelve minutes of reclaim thrash, port timeouts and celld self-fencing. Watch high events alongside request latency.
- Shared slice: `MemoryMax=28G` on a declared 32 GiB guest (32768 MiB). The two high marks set the floor: 16 + 12 = 28 GiB. Their hard caps total 32 GiB, or 36 GiB with the backup worker. These are ceilings, not reservations. Storage bursts or a concurrent backup require slack or reclaim; the parent can still OOM-kill a member below its own cap.

Bare fleet runs default to 28G. Stage files must explicitly set `RAT_KING_SLICE_MEMORY_MAX=28G`. Fleet refuses inventory caps other than the declared celld max. An explicit 18G or equivalent keeps the declared 16G high mark. Neither service can use its full burst allowance unless the other slice members leave room. Pilot and proof keep their previous limits.

Online fleet plans and deployments require lxcfs `MemTotal` to equal the declared 32768 MiB (33554432 kB) and leave 4 GiB outside the slice. The guest root cgroup reports `max` inside this namespace and does not identify the guest limit. Offline planning cannot attest to guest capacity.

Do not use these settings on a 16 GiB guest. The previous 15G slice left only 1 GiB outside it. The old 7G celld cap plus storage's 8G high mark filled that slice. Raising celld to 8G then would have left no room for the kernel.

## Alarms and pre-stop evidence

The shared `unit_memory` reader asks systemd for each unit's `ControlGroup`, `MemoryCurrent`, `MemoryMax` and `MemoryPeak`. It reads `anon` and `file` from that cgroup's `memory.stat`, not the cgroup root or the collector's own cgroup. Unreadable values become null. Each systemd sample has a three-second timeout.

Health persists samples for celld and storage under `stopMemory`. The digest warns, and the existing `digest.fail` fleet alarm fires at warning severity, when a unit's latest pre-stop anonymous memory reaches 60% of its unit cap and has grown at least 512 MiB over the median of three or more earlier nights at the same cap. At the new caps the thresholds are 60% of 18 GiB for celld and 60% of 12 GiB for storage. Check peaks and memory events each day while collecting the first four samples and watch for growth below the higher thresholds. Samples at an older cap do not count, so after a cap change that unit's warning stays silent until four nightly backups have run at the new cap. Charged file cache, lifetime peaks and slice charge do not trigger this warning. Missing anonymous accounting or an unusable unit cap also warns. Older digest rows remain decodable.

The warning reads the nightly pre-stop samples, so a daytime spike alone does not raise it. It leaves 40% of each unit cap for investigation and growth. It cannot guarantee hours of notice for a sudden shutdown allocation burst.

Immediately before arming recovery, `BACKUP_STOP_MEMORY` logs `anon`, `file`, `current`, `max` and `peak` for celld, storage and the slice. High memory, missing files, malformed samples and sampling timeouts do not prevent arming. Existing unit-age, restart-marker and clean-shutdown guards remain intact. Comparing these pre-stop samples with the post-stop peak and periodic anonymous-memory samples should distinguish ordinary growth from a shutdown spike.

The earlier fixed-headroom refusal is removed. Its 2 GiB charged-memory cutoff could defer a healthy backup and its warning could fire on ordinary cache. Restarting on every Worker deploy is not justified by the generation-free evidence.

## Deployment, plan and rollback

The desk owns deployment and the planned restart notice. Refresh the backup runner and the operator bundle used for health and alarms. No shared lifecycle policy changes or new flags are introduced.

For the storage-only follow-up, require the prior applied receipt, matching fragment hashes, 10G/12G storage declarations or their already rewritten equivalents, and exactly two storage runtime controls at 12G/14G. Preserve these as `.before-weed-headroom` without touching the five `.before-memory` copies. The transition reloads without restarting. Expect the subsequent unit update to announce both storage and celld restarts.

Fleet ship checks capacity and inventory first. Before the normal provider plan it recognizes exactly five runtime memory controls on the managed slice, storage and celld fragments. It writes the approved memory directives without changing other lines, preserves those five files with a `.before-memory` suffix and reloads the user manager. Unexpected controls refuse the transition. No blanket revert runs. Before the first control removal the transition records fragment and control hashes, invocation IDs and both service samples in `$XDG_RUNTIME_DIR/rat-king-memory-transition.json`. A partial receipt means the ship stopped before verification. Inspect the journal and preserved controls, then retry the same approved ship. It resumes only if the new fragments, invocations, remaining controls and every missing control's backup match. A changed or missing copy requires operator review; do not restore the old fragments under the lower limits.

Read `FLEET_MEMORY_TRANSITION` for fragment hashes, unchanged invocation IDs and effective limits. Storage cache and high events can spike during reclaim. The transition checks both services before and after reload. Anonymous memory at or above 90% of the new high mark (14.4 GiB for celld, 10.8 GiB for storage) or any increase in OOM kills refuses the ship. A second run against matching live units verifies without a write or reload. The provider guard still applies after the transition. `FLEET_RELEASE_PLAN` reports expected follow-on restarts separately; a storage change can restart celld too.

For the SeaweedFS and slice limits, expect a slice update and a SeaweedFS unit update. Reconciliation reloads the slice without restarting it. The slice hash is a readiness dependency, not a storage restart fingerprint. The SeaweedFS unit text changes, so the ship restarts SeaweedFS. Systemd also restarts celld through `Requires=`, even when celld's unit is unchanged. Confirm the actual plan against the saved state; unrelated drift can change it.

Legacy `ship` deploys from the exact candidate checkout. `ship-prepared` uses the installed signer's stack code, not the candidate's `stop-memory.ts`. If using prepared ship, update the trusted signer tree before applying the candidate. Publishing a new prepared bundle by itself does not change unit limits.

Resource declarations also require exclusive control of declared resource directives. Planning and reconciliation inspect systemd's effective `DropInPaths` and refuse persistent or runtime `systemd/user.control` files that assign a declared resource directive, even when the values match. The refusal names the file and directive and gives a reversible `mv -n` command, followed by manager reload and a fresh plan. It does not delete operator files or change services. Ordinary non-control drop-ins and undeclared directives are outside this guard. An unreadable control drop-in also refuses because its effect cannot be checked. Reconciliation rechecks before writing or changing lifecycle state.

Before disabling drop-ins, inspect the underlying files and current memory use. Removing the live SeaweedFS overrides and reloading brings back the old unit limits until the ship rewrites the unit. If the old file has `MemoryHigh=4G` and `MemoryMax=4608M`, the reload can bring back throttling or OOM under load. Check the total charge and how much is reclaimable, not just anonymous memory. Only proceed when the old limits can hold current demand and the candidate is ready to plan and apply. Do not edit the managed unit in place.

Do not manually remove the five expected controls ahead of the automated transition. If other controls block it, inspect their owner and purpose first. A reload can reveal a shadowed control.

After the planned restart, confirm the candidate version, mailbox health, both units' effective limits and the slice cap. At the next authorized backup, inspect `BACKUP_STOP_MEMORY`, `Result=success` and the verified archive. Record the post-restart peaks and memory events for SeaweedFS and the slice.

Rollback restores the previous bundles and declarations, not data. Restoring a previous SeaweedFS limit can reintroduce throttling and restart both services. Inspect demand before lowering a cap.
