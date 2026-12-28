#!/usr/bin/env bash
# Read-only: break the Functions host storage account's transactions down by
# API name, so a storage cost spike (#1042) can be pinned on one operation
# before anything is changed. Uses only `az ... list/show` metric reads.
#
# Usage: bash tools/storage-transactions.sh [hours=24] [resource-group=rg-feasly-dev]
# Needs: az login with Monitoring Reader (or Reader) on the resource group.
set -euo pipefail

HOURS="${1:-24}"
RG="${2:-rg-feasly-dev}"

if ! [[ "$HOURS" =~ ^[0-9]+$ ]] || [ "$HOURS" -lt 1 ] || [ "$HOURS" -gt 720 ]; then
  echo "hours must be an integer 1-720 (got '$HOURS')" >&2
  exit 2
fi

SA_ID="$(az storage account list -g "$RG" --query "[0].id" -o tsv)"
if [ -z "$SA_ID" ]; then
  echo "no storage account found in $RG" >&2
  exit 1
fi
echo "storage account: ${SA_ID##*/}   window: last ${HOURS}h"
echo

START="$(date -u -d "-${HOURS} hours" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v-"${HOURS}"H +%Y-%m-%dT%H:%M:%SZ)"

# Per service (blob/queue/table/file) so "All Other Operations" can be told
# apart from blob reads; account-level Transactions supports the ApiName split.
for svc in blobServices queueServices tableServices fileServices; do
  echo "== ${svc} — transactions by ApiName (descending) =="
  az monitor metrics list \
    --resource "${SA_ID}/${svc}/default" \
    --metric Transactions \
    --dimension ApiName \
    --aggregation Total \
    --interval PT1H \
    --start-time "$START" \
    -o json |
    node -e '
      const hours = Number(process.argv[1]);
      let raw = "";
      process.stdin.on("data", (c) => (raw += c)).on("end", () => {
        const series = JSON.parse(raw).value?.[0]?.timeseries ?? [];
        const rows = series
          .map((s) => ({
            api: s.metadatavalues?.find((m) => /apiname/i.test(m.name?.value ?? ""))?.value ?? "?",
            total: (s.data ?? []).reduce((a, d) => a + (d.total ?? 0), 0),
          }))
          .filter((r) => r.total > 0)
          .sort((a, b) => b.total - a.total);
        if (!rows.length) return console.log("  (none)\n");
        for (const r of rows)
          console.log(`  ${r.api.padEnd(32)} ${String(r.total).padStart(10)}  ${(r.total / hours / 3600).toFixed(3)}/s`);
        console.log("");
      });
    ' "$HOURS"
done
