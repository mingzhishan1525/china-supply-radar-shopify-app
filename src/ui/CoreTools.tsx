import { useState } from "react";
import {
  Button,
  Card,
  InlineStack,
  BlockStack,
  Text,
  Banner,
} from "@shopify/polaris";
import { parseCSV, asCSV, columns } from "../domain/supplierCsv.ts";
import { planDates, type Schedule } from "../domain/intelligence.ts";
type Supplier = {
  id: string;
  name: string;
  leadTimeDays: number;
  schedule?: string | null;
};
type Preview = {
  results: {
    line: number;
    name: string;
    sku: string;
    action: string;
    errors: string[];
    conflicts: string[];
    fields: Record<string, string>;
  }[];
  digest: string;
};
type Submit = <T>(data: unknown) => Promise<T>;
function download(name: string, text: string) {
  const a = document.createElement("a");
  a.download = name;
  a.href = URL.createObjectURL(
    new Blob([text], { type: "text/csv;charset=utf-8" }),
  );
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
export function CoreTools({
  suppliers,
  submit,
  refresh,
}: {
  suppliers: Supplier[];
  submit: Submit;
  refresh: () => Promise<void>;
}) {
  const [text, setText] = useState(""),
    [head, setHead] = useState<string[]>([]),
    [mapping, setMapping] = useState<string[]>([]),
    [preview, setPreview] = useState<Preview | null>(null),
    [accept, setAccept] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState(""),
    [selected, pick] = useState("");
  const supplier = suppliers.find((s) => s.id === selected) ?? suppliers[0];
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const reset = () => {
    setPreview(null);
    setAccept(false);
  };
  const conflict = preview?.results.some((r) => r.conflicts.length);
  return (
    <div className="csr-tools">
      <BlockStack gap="400">
        <Card>
          <BlockStack gap="300">
            <Text as="h2" variant="headingMd">
              Supplier CSV · Manual migration assistance
            </Text>
            <p>
              Use your own records. No direct Stocky connection. Import one SKU
              per row or leave SKU empty for a supplier only. Blank optional
              values keep existing data.
            </p>
            <InlineStack gap="200">
              <Button
                onClick={() => download("supplier-template.csv", asCSV([]))}
              >
                Download template
              </Button>
              <Button
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const data = await submit<{ csv: string }>({
                      action: "export",
                    });
                    download("suppliers.csv", data.csv);
                  })
                }
              >
                Export suppliers
              </Button>
            </InlineStack>
            <p>
              Export includes visible suppliers and SKU links. Lead time and MOQ
              are supplier defaults. SKU overrides and shutdowns are excluded.
            </p>
            <label>
              Import CSV · UTF-8, up to 500 rows
              <input
                type="file"
                accept=".csv"
                disabled={busy}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  reset();
                  setText("");
                  setHead([]);
                  if (file)
                    void run(async () => {
                      if (file.size > 500000)
                        throw Error("Maximum file size is 500 KB");
                      const data = await file.text(),
                        [header] = parseCSV(data);
                      setText(data);
                      setHead(header);
                      setMapping(header.map((v) => v.trim().toLowerCase()));
                    });
                }}
              />
            </label>
            {text && (
              <>
                <div className="csr-fields">
                  {head.map((h, i) => (
                    <label key={i}>
                      {h}
                      <select
                        disabled={busy}
                        value={columns.includes(mapping[i]) ? mapping[i] : ""}
                        onChange={(e) => {
                          reset();
                          setMapping(
                            mapping.map((v, k) =>
                              k === i ? e.target.value : v,
                            ),
                          );
                        }}
                      >
                        <option value="">Choose field</option>
                        {columns.map((c) => (
                          <option key={c}>{c}</option>
                        ))}
                      </select>
                    </label>
                  ))}
                </div>
                <InlineStack>
                  <Button
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        reset();
                        setPreview(
                          await submit<Preview>({
                            action: "preview",
                            mapping,
                            text,
                          }),
                        );
                      })
                    }
                  >
                    Preview rows
                  </Button>
                </InlineStack>
              </>
            )}
            {preview && (
              <>
                <div className="csr-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>Row</th>
                        <th>Review</th>
                        {columns.map((c) => (
                          <th key={c}>{c}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {preview.results.map((r) => (
                        <tr key={r.line}>
                          <td>{r.line}</td>
                          <td>
                            {r.action}{" "}
                            <strong>
                              {[...r.errors, ...r.conflicts].join(" · ")}
                            </strong>
                          </td>
                          {columns.map((c) => (
                            <td key={c}>{r.fields[c] || "—"}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {conflict && (
                  <label>
                    <input
                      type="checkbox"
                      checked={accept}
                      onChange={(e) => setAccept(e.target.checked)}
                    />{" "}
                    I approve the listed changes. Reassigning a SKU clears its
                    supplier code, mapping notes and overrides and resets the
                    buffer to 7 days.
                  </label>
                )}
                <InlineStack>
                  <Button
                    variant="primary"
                    disabled={
                      busy ||
                      preview.results.some((r) => r.errors.length > 0) ||
                      Boolean(conflict && !accept)
                    }
                    onClick={() =>
                      void run(async () => {
                        await submit({
                          action: "commit",
                          mapping,
                          text,
                          digest: preview.digest,
                          accept,
                        });
                        setMessage(
                          "Import committed. Review supplier assignments.",
                        );
                        reset();
                        await refresh();
                      })
                    }
                  >
                    Confirm import
                  </Button>
                </InlineStack>
              </>
            )}
          </BlockStack>
        </Card>
        {supplier && (
          <Card>
            <BlockStack gap="300">
              <Text as="h2" variant="headingMd">
                Supplier shutdown calendar
              </Text>
              <label>
                Supplier
                <select
                  value={supplier.id}
                  onChange={(e) => pick(e.target.value)}
                >
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
              <Calendar
                key={supplier.id + supplier.schedule}
                supplier={supplier}
                busy={busy}
                save={(schedule) =>
                  void run(async () => {
                    await submit({
                      action: "schedule",
                      supplierId: supplier.id,
                      schedule,
                    });
                    setMessage(
                      schedule ? "Schedule saved." : "SKU defaults restored.",
                    );
                    await refresh();
                  })
                }
              />
            </BlockStack>
          </Card>
        )}
        {error && <Banner tone="critical">{error}</Banner>}
        {message && <Banner tone="success">{message}</Banner>}
      </BlockStack>
    </div>
  );
}
function Calendar({
  supplier,
  busy,
  save,
}: {
  supplier: Supplier;
  busy: boolean;
  save: (s: Schedule | null) => void;
}) {
  const [s, set] = useState<Schedule>(
    supplier.schedule
      ? JSON.parse(supplier.schedule)
      : {
          basis: "calendar",
          production: supplier.leadTimeDays,
          shipping: 0,
          customs: 0,
          receiving: 0,
          buffer: 7,
          ramp: 0,
          closures: [],
        },
  );
  const [po, date] = useState(new Date().toISOString().slice(0, 10));
  let preview;
  try {
    preview = planDates(Date.parse(po), s, 0);
  } catch {}
  return (
    <>
      <p>
        PO confirmation is day 0 (UTC). Closed dates are inclusive. Weekdays
        exclude weekends from production only. Restart time is a fixed delay
        after a closure. Transit, customs, receiving and safety use calendar
        days.
      </p>
      <div className="csr-fields">
        <label>
          Preview PO date
          <input
            type="date"
            value={po}
            onChange={(e) => date(e.target.value)}
          />
        </label>
        <label>
          Production basis
          <select
            value={s.basis}
            onChange={(e) =>
              set({ ...s, basis: e.target.value as Schedule["basis"] })
            }
          >
            <option value="calendar">Calendar days</option>
            <option value="weekdays">Monday to Friday</option>
          </select>
        </label>
        {(
          [
            "production",
            "shipping",
            "customs",
            "receiving",
            "ramp",
            "buffer",
          ] as const
        ).map((k) => (
          <label key={k}>
            {
              {
                production: "Production",
                shipping: "Transit",
                customs: "Customs",
                receiving: "Receiving",
                ramp: "Restart delay",
                buffer: "Safety buffer",
              }[k]
            }{" "}
            · days
            <input
              type="number"
              min="0"
              max="730"
              value={Number.isFinite(s[k]) ? s[k] : ""}
              onChange={(e) => set({ ...s, [k]: e.target.valueAsNumber })}
            />
          </label>
        ))}
      </div>
      {s.closures.map((range, i) => (
        <div key={i} className="csr-fields">
          {range.map((v, j) => (
            <label key={j}>
              {j ? "Closed through" : "Closed from"}
              <input
                type="date"
                value={v}
                onChange={(e) => {
                  const closures = structuredClone(s.closures);
                  closures[i][j] = e.target.value;
                  set({ ...s, closures });
                }}
              />
            </label>
          ))}
          <Button
            onClick={() =>
              set({ ...s, closures: s.closures.filter((_, k) => i !== k) })
            }
          >
            Remove interval
          </Button>
        </div>
      ))}
      <InlineStack>
        <Button
          onClick={() => set({ ...s, closures: [...s.closures, ["", ""]] })}
        >
          Add shutdown
        </Button>
      </InlineStack>
      <div className="csr-preview">
        {preview && po ? (
          <>
            Completion <b>{preview.completion}</b> · Arrival{" "}
            <b>{preview.arrival}</b> · Closed days skipped{" "}
            <b>{preview.closedDays}</b>
          </>
        ) : (
          "Check all dates and durations."
        )}
      </div>
      <p>
        Saving applies these durations to all mapped SKUs for this supplier,
        overriding individual lead times and buffers until restored. The preview
        date is not saved.
      </p>
      <InlineStack gap="200">
        <Button
          variant="primary"
          disabled={busy || !preview || !po}
          onClick={() => save(s)}
        >
          Apply supplier schedule
        </Button>
        {supplier.schedule && (
          <Button disabled={busy} onClick={() => save(null)}>
            Restore SKU defaults
          </Button>
        )}
      </InlineStack>
    </>
  );
}
