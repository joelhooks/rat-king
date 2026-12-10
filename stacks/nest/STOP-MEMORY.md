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

- Celld: `MemoryMax=8G` by default, overridden to `6G` in fleet inventory. The 4.62 GB anonymous kill sample is about 4.30 GiB. A cgroup cap also covers file and kernel memory, so the difference is not all free application headroom.
- Storage: `MemoryMax=7680M` (7.5 GiB), no `MemoryHigh`. After the 2026-12-10 runtime raise to a 6 GiB high mark, SeaweedFS reached a 6.44 GB cgroup peak during that night's publish, so a 6.5 GiB cap would have left about 0.5 GiB of headroom; most of that charge was reclaimable file cache (1.9 GiB anonymous at rest), but the anonymous share at peak was not measured. On 2026-12-09 the 4608M cap OOM-killed SeaweedFS after the backup restart. On 2026-12-10 a 4 GiB high mark caused twelve minutes of reclaim thrash after restart (4.4 million high events, port timeouts and celld self-fencing). The kernel can still reclaim clean file cache at the hard cap, without the separate `MemoryHigh` throttle. The hard cap can still OOM-kill the service if reclaim cannot free enough memory. Measure the Go heap after restart before choosing a `GOMEMLIMIT`.
- Shared slice: `MemoryMax=11G`. That leaves about 1 GiB outside the slice on a 12 GiB no-swap host. The SeaweedFS and live celld caps alone total 13.5 GiB, 2.5 GiB above the slice cap (4.5 GiB above it with the default 8 GiB celld cap). The backup worker can charge up to another 4 GiB. The slice is the aggregate hard guard, not a reservation for each member. Coincident demand can still cause OOM inside the slice.

`config.ts` defaults the fleet slice to `11G` for bare-environment runs. A stage config file must still set `RAT_KING_SLICE_MEMORY_MAX`, because `stage-config.ts` requires it; set it to `11G` before shipping. Deleting it makes the stage config invalid. Pilot and proof keep their own slice defaults and still receive the same SeaweedFS unit cap; their slices impose the tighter bound.

## Alarms and pre-stop evidence

The shared `unit_memory` reader asks systemd for each unit's `ControlGroup`, `MemoryCurrent`, `MemoryMax` and `MemoryPeak`. It reads `anon` and `file` from that cgroup's `memory.stat`, not the cgroup root or the collector's own cgroup. Unreadable values become null. Each systemd sample has a three-second timeout.

Health persists samples for celld and storage under `stopMemory`. The digest warns, and the existing `digest.fail` fleet alarm fires at warning severity, when a unit's latest pre-stop anonymous memory reaches 60% of its unit cap and has grown at least 512 MiB over the median of three or more earlier nights at the same cap. The thresholds are 3.6 GiB for live celld (4.8 GiB at the default cap) and 4.5 GiB for storage. Samples at an older cap do not count, so after this change the storage warning stays silent until four nightly backups have run at `7680M`. Charged file cache, lifetime peaks and slice charge do not trigger this warning. Missing anonymous accounting or an unusable unit cap also warns. Older digest rows remain decodable.

The warning reads the nightly pre-stop samples, so a daytime spike alone does not raise it. It leaves 40% of each unit cap for investigation and growth. It cannot guarantee hours of notice for a sudden shutdown allocation burst.

Immediately before arming recovery, `BACKUP_STOP_MEMORY` logs `anon`, `file`, `current`, `max` and `peak` for celld, storage and the slice. High memory, missing files, malformed samples and sampling timeouts do not prevent arming. Existing unit-age, restart-marker and clean-shutdown guards remain intact. Comparing these pre-stop samples with the post-stop peak and periodic anonymous-memory samples should distinguish ordinary growth from a shutdown spike.

The earlier fixed-headroom refusal is removed. Its 2 GiB charged-memory cutoff could defer a healthy backup and its warning could fire on ordinary cache. Restarting on every Worker deploy is not justified by the generation-free evidence.

## Deployment, plan and rollback

The desk owns deployment and the planned restart notice. Refresh the backup runner and the operator bundle used for health and alarms. No shared lifecycle policy changes or new flags are introduced.

Expect a slice update and a SeaweedFS unit update. Reconciliation reloads the slice without restarting it. The slice hash is a readiness dependency, not a storage restart fingerprint. The SeaweedFS unit text changes, so the ship restarts SeaweedFS. Systemd also restarts celld through `Requires=`, even when celld's unit is unchanged. Confirm the actual plan against the saved state; unrelated drift can change it.

Legacy `ship` deploys from the exact candidate checkout. `ship-prepared` uses the installed signer's stack code, not the candidate's `stop-memory.ts`. If using prepared ship, update the trusted signer tree before applying the candidate. Publishing a new prepared bundle by itself does not change unit limits.

Resource declarations also require exclusive control of declared resource directives. Planning and reconciliation inspect systemd's effective `DropInPaths` and refuse persistent or runtime `systemd/user.control` files that assign a declared resource directive, even when the values match. The refusal names the file and directive and gives a reversible `mv -n` command, followed by manager reload and a fresh plan. It does not delete operator files or change services. Ordinary non-control drop-ins and undeclared directives are outside this guard. An unreadable control drop-in also refuses because its effect cannot be checked. Reconciliation rechecks before writing or changing lifecycle state.

Before disabling drop-ins, inspect the underlying files and current memory use. Removing the live SeaweedFS overrides and reloading brings back the old unit limits until the ship rewrites the unit. If the old file has `MemoryHigh=4G` and `MemoryMax=4608M`, the reload can bring back throttling or OOM under load. Check the total charge and how much is reclaimable, not just anonymous memory. Only proceed when the old limits can hold current demand and the candidate is ready to plan and apply. Do not edit the managed unit in place.

Disable both the SeaweedFS `MemoryHigh` and `MemoryMax` overrides, including any shadowed runtime copy. The new declaration omits `MemoryHigh`, so the conflict guard will not catch a leftover override that sets only that directive. Inspect the slice for any `MemoryMax` override as well. Then reload the manager, check effective drop-ins again, and run a fresh plan. Reload can reveal another override and does not restart services.

After the planned restart, confirm the candidate version, mailbox health, both units' effective limits and the slice cap. At the next authorized backup, inspect `BACKUP_STOP_MEMORY`, `Result=success` and the verified archive. Record the post-restart peaks and memory events for SeaweedFS and the slice.

Rollback restores the previous bundles and declarations, not data. Restoring a previous SeaweedFS limit can reintroduce throttling and restart both services. Inspect demand before lowering a cap.
