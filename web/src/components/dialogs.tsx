import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { QRCodeSVG } from "qrcode.react";
import { toast } from "sonner";
import { Copy, ExternalLink } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { api, machinePath } from "@/lib/api";
import { SIZES, type Machine, type Pairing, type Provider } from "@/lib/types";

export type DialogKind =
  | "create"
  | "pair"
  | "sleep"
  | "keep"
  | "resize"
  | "budget"
  | "project"
  | "antigravity"
  | "delete"
  | "forget-antigravity"
  | "provider-off"
  | "overage";

export interface DialogState {
  kind: DialogKind;
  machine?: Machine;
  pairing?: Pairing;
  provider?: Provider;
}

function ChoiceSelect({
  id,
  value,
  onValueChange,
  options,
}: {
  id: string;
  value: string;
  onValueChange: (value: string) => void;
  options: ReadonlyArray<{ value: string; label: ReactNode }>;
}) {
  return (
    <Select
      value={value}
      items={options}
      modal={false}
      onValueChange={(next) => {
        if (next !== null) onValueChange(next);
      }}
    >
      <SelectTrigger id={id} className="h-9 w-full bg-input/30">
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="start" alignItemWithTrigger={false}>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function Field({ label, htmlFor, children, hint }: { label: string; htmlFor: string; children: ReactNode; hint?: string }) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** A dialog whose form runs `submit`; it closes when that resolves to anything but `false`. */
function FormDialog(props: {
  title: string;
  description?: ReactNode;
  submitLabel: string;
  destructive?: boolean;
  onClose: () => void;
  submit: () => Promise<boolean | void>;
  children?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      if ((await props.submit()) !== false) props.onClose();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent>
        <form onSubmit={onSubmit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{props.title}</DialogTitle>
            {props.description && <DialogDescription>{props.description}</DialogDescription>}
          </DialogHeader>
          {props.children}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={props.onClose}>
              Cancel
            </Button>
            <Button type="submit" variant={props.destructive ? "destructive" : "default"} disabled={busy}>
              {props.submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

async function copyText(value: string) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
    } else if (!copyWithFallback(value)) {
      throw new Error("copy failed");
    }
    toast.success("Copied");
  } catch {
    if (copyWithFallback(value)) toast.success("Copied");
    else toast.error("Copy failed: select the text instead");
  }
}

/** The panel is plain HTTP on the private network, where the clipboard API is missing. */
function copyWithFallback(value: string) {
  const field = document.createElement("textarea");
  field.value = value;
  field.setAttribute("readonly", "");
  field.style.position = "fixed";
  field.style.left = "-9999px";
  document.body.append(field);
  field.select();
  try {
    return document.execCommand("copy");
  } finally {
    field.remove();
  }
}

function CopyField({ value }: { value: string }) {
  return (
    <div className="flex gap-2">
      <Input readOnly value={value} className="font-mono text-xs" aria-label="Link" onFocus={(e) => e.currentTarget.select()} />
      <Button type="button" variant="outline" size="icon" aria-label="Copy" onClick={() => void copyText(value)}>
        <Copy />
      </Button>
    </div>
  );
}

export function ProviderOffDialog({
  provider,
  onClose,
  onTurnOff,
}: {
  provider: Provider;
  onClose: () => void;
  onTurnOff: (force: boolean) => Promise<void>;
}) {
  const [when, setWhen] = useState("finish");
  return (
    <FormDialog
      title={`Turn ${provider.name} off?`}
      description={`Nothing creates or wakes its machines until you turn it on again. Their disks and chats stay.${
        provider.name === "boat" ? " boat may delete a machine's disk after 14 days asleep." : ""
      }`}
      submitLabel={`Turn ${provider.name} off`}
      destructive
      onClose={onClose}
      submit={() => onTurnOff(when === "now")}
    >
      {provider.awake > 0 && (
        <Field label={`${provider.awake === 1 ? "1 machine is" : `${provider.awake} machines are`} awake`} htmlFor="provider-off-when">
          <ChoiceSelect
            id="provider-off-when"
            value={when}
            onValueChange={setWhen}
            options={[
              { value: "finish", label: "Let working agents finish, then sleep" },
              { value: "now", label: "Stop them all now, agents included" },
            ]}
          />
        </Field>
      )}
    </FormDialog>
  );
}

export function OverageDialog({ provider, onClose, onAllow }: { provider: Provider; onClose: () => void; onAllow: () => Promise<void> }) {
  return (
    <FormDialog
      title={`Allow extra billing on ${provider.name}?`}
      description={`Its machines start again, and ${provider.name} charges their time on top of your plan. This ends when the plan renews or you turn ${provider.name} off.`}
      submitLabel="Allow extra billing"
      onClose={onClose}
      submit={onAllow}
    />
  );
}

export function PairDialog({ machine, pairing, onClose }: { machine: Machine; pairing: Pairing; onClose: () => void }) {
  const url = pairing.httpsPairingUrl ?? pairing.pairingUrl;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Pair an app with {machine.name}</DialogTitle>
          <DialogDescription>
            Scan it with the T3 Code app or open it on a computer. One use, until {new Date(pairing.expiresAt).toLocaleTimeString()}.
          </DialogDescription>
        </DialogHeader>
        <div className="mx-auto rounded-lg bg-white p-3">
          <QRCodeSVG value={url} size={200} marginSize={1} />
        </div>
        <CopyField value={url} />
        {pairing.httpsPairingUrl && (
          <div className="grid gap-1.5">
            <p className="text-xs text-muted-foreground">Over NetBird without HTTPS</p>
            <CopyField value={pairing.pairingUrl} />
          </div>
        )}
        <DialogFooter>
          <a className={buttonVariants({ variant: "outline" })} href={pairing.appLink}>
            <ExternalLink /> Open in T3 Code
          </a>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function CreateDialog({
  onClose,
  onCreate,
}: {
  onClose: () => void;
  onCreate: (input: { name: string; size: string; provider?: string }) => void;
}) {
  const [name, setName] = useState("");
  const [size, setSize] = useState("default");
  const [providers, setProviders] = useState<string[]>([]);
  const [provider, setProvider] = useState("");
  useEffect(() => {
    void api<{ providers?: string[]; defaultProvider?: string }>("GET", "/version")
      .then((v) => {
        setProviders(v.providers ?? []);
        setProvider((current) => current || v.defaultProvider || v.providers?.[0] || "");
      })
      .catch(() => {});
  }, []);
  return (
    <FormDialog
      title="New machine"
      description="A cloud sandbox with T3 Code, Claude, Codex, OpenCode, Copilot and Antigravity. It takes about a minute."
      submitLabel="Create machine"
      onClose={onClose}
      submit={async () => {
        onCreate({ name, size, provider: provider || undefined });
      }}
    >
      <Field label="Name" htmlFor="name" hint="Lowercase letters, digits and dashes, starting with a letter.">
        <Input id="name" value={name} onChange={(e) => setName(e.target.value.toLowerCase())} required pattern="[a-z][a-z0-9-]{0,29}" autoComplete="off" autoFocus />
      </Field>
      {providers.length > 1 && (
        <Field label="Cloud" htmlFor="provider">
          <ChoiceSelect
            id="provider"
            value={provider}
            onValueChange={setProvider}
            options={providers.map((p) => ({
              value: p,
              label: p === "instabox" ? "instabox.sh" : p === "boat" ? "boat.dev" : p,
            }))}
          />
        </Field>
      )}
      <Field label="Size" htmlFor="size">
        <ChoiceSelect
          id="size"
          value={size}
          onValueChange={setSize}
          options={SIZES.map((s) => ({ value: s, label: s }))}
        />
      </Field>
    </FormDialog>
  );
}

export function SleepDialog({ machine, onClose, run }: { machine: Machine; onClose: () => void; run: Runner }) {
  const [force, setForce] = useState(false);
  return (
    <FormDialog
      title={`Put ${machine.name} to sleep`}
      description="It saves what apps show while it sleeps, then stops. It wakes on its own when you send it a message."
      submitLabel="Sleep"
      onClose={onClose}
      submit={async () => run(machine, "Sleep", () => api("POST", machinePath(machine.name, "/sleep"), { force }), `${machine.name} is going to sleep`)}
    >
      <label className="flex cursor-pointer items-center gap-2 text-sm">
        <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} className="size-4 accent-primary" />
        Stop at once, even if an agent is working
      </label>
    </FormDialog>
  );
}

export function KeepAwakeDialog({ machine, onClose, run }: { machine: Machine; onClose: () => void; run: Runner }) {
  const [value, setValue] = useState("1");
  return (
    <FormDialog
      title={`Keep ${machine.name} awake`}
      description="Afterwards it sleeps on its own once nobody uses it."
      submitLabel="Save"
      onClose={onClose}
      submit={async () => {
        const body = value === "off" ? { minutes: 0 } : value === "forever" ? { minutes: null } : { hours: Number(value) };
        run(machine, "Keep awake", () => api("POST", machinePath(machine.name, "/keep-awake"), body), value === "off" ? `${machine.name} sleeps when idle` : `${machine.name} stays awake`);
      }}
    >
      <Field label="For how long" htmlFor="keep">
        <ChoiceSelect
          id="keep"
          value={value}
          onValueChange={setValue}
          options={[
            { value: "1", label: "1 hour" },
            { value: "4", label: "4 hours" },
            { value: "8", label: "8 hours" },
            { value: "24", label: "24 hours" },
            { value: "forever", label: "Until I stop it" },
            { value: "off", label: "Stop keeping it awake" },
          ]}
        />
      </Field>
    </FormDialog>
  );
}

export function ResizeDialog({ machine, onClose, run }: { machine: Machine; onClose: () => void; run: Runner }) {
  const [size, setSize] = useState(machine.size);
  return (
    <FormDialog
      title={`Resize ${machine.name}`}
      description="A running machine restarts on the new size. Refused while an agent works."
      submitLabel="Resize"
      onClose={onClose}
      submit={async () => run(machine, "Resize", () => api("POST", machinePath(machine.name, "/resize"), { size }), `${machine.name} is ${size} now`)}
    >
      <Field label="Size" htmlFor="resize">
        <ChoiceSelect
          id="resize"
          value={size}
          onValueChange={setSize}
          options={SIZES.map((s) => ({ value: s, label: s }))}
        />
      </Field>
    </FormDialog>
  );
}

export function BudgetDialog({ machine, onClose, onSaved }: { machine: Machine; onClose: () => void; onSaved: () => void }) {
  const [dollars, setDollars] = useState(machine.dailyBudget?.toString() ?? "");
  return (
    <FormDialog
      title={`Daily budget for ${machine.name}`}
      description="Past it, keep-awake holds are dropped so it sleeps when idle. A working agent is never stopped."
      submitLabel="Save budget"
      onClose={onClose}
      submit={async () => {
        await api("POST", machinePath(machine.name, "/budget"), { dollars: dollars.trim() ? Number(dollars) : null });
        toast.success(dollars.trim() ? `${machine.name}: $${dollars} a day` : `${machine.name}: no budget`);
        onSaved();
      }}
    >
      <Field label="Dollars a day" htmlFor="budget" hint="Leave it empty for no budget.">
        <Input id="budget" type="number" min="0.01" step="0.01" inputMode="decimal" value={dollars} onChange={(e) => setDollars(e.target.value)} />
      </Field>
    </FormDialog>
  );
}

export function ProjectDialog({ machine, onClose, run }: { machine: Machine; onClose: () => void; run: Runner }) {
  const [projects, setProjects] = useState<{ id: string; name: string; repository: string | null }[] | null>(null);
  const [project, setProject] = useState("");
  useEffect(() => {
    api<{ projects: { id: string; name: string; repository: string | null }[] }>("GET", "/hub/projects").then(
      (out) => {
        setProjects(out.projects);
        setProject(out.projects[0]?.id ?? "");
      },
      (error) => {
        toast.error(`Projects on the mini PC: ${(error as Error).message}`);
        onClose();
      },
    );
  }, [onClose]);
  return (
    <FormDialog
      title={`Add a project to ${machine.name}`}
      description="Cloned on the machine with its .env files. Wakes the machine if it sleeps."
      submitLabel="Add project"
      onClose={onClose}
      submit={async () => {
        if (!project) return false;
        run(machine, "Add project", async () => {
          const out = await api<{ project: string; failed: string[] }>("POST", machinePath(machine.name, "/projects"), { project });
          if (out.failed.length) toast.warning(`Added ${out.project}; not copied: ${out.failed.join("; ")}`);
        }, "Project added");
      }}
    >
      <Field label="Project from the mini PC" htmlFor="project">
        {projects === null ? (
          <p className="text-sm text-muted-foreground">Loading projects…</p>
        ) : projects.length === 0 ? (
          <p className="text-sm text-muted-foreground">The mini PC's T3 has no project with a Git remote.</p>
        ) : (
          <ChoiceSelect
            id="project"
            value={project}
            onValueChange={setProject}
            options={projects.map((p) => ({
              value: p.id,
              label: `${p.name}${p.repository ? ` (${p.repository})` : ""}`,
            }))}
          />
        )}
      </Field>
    </FormDialog>
  );
}

export function AntigravityDialog({ machine, onClose }: { machine: Machine; onClose: () => void }) {
  const [link, setLink] = useState<string | null>(null);
  const [code, setCode] = useState("");
  useEffect(() => {
    api<Record<string, any>>("POST", machinePath(machine.name, "/signin/antigravity"), {}).then(
      (out) => {
        if (out.signedIn) {
          toast.success(`${machine.name}: Antigravity is signed in.${out.sharedWithNewMachines ? " New machines get the same sign-in." : ""}`);
          onClose();
        } else setLink(out.url ?? out.link ?? out.signInUrl ?? out.authUrl ?? null);
      },
      (error) => {
        toast.error((error as Error).message);
        onClose();
      },
    );
  }, [machine.name, onClose]);
  return (
    <FormDialog
      title={`Sign Antigravity in on ${machine.name}`}
      description="Open Google's page, sign in, then paste the code Google shows. New machines get the same sign-in."
      submitLabel="Finish sign-in"
      onClose={onClose}
      submit={async () => {
        const out = await api<Record<string, any>>("POST", machinePath(machine.name, "/signin/antigravity"), { code: code.trim() });
        if (!out.signedIn) {
          toast.error("Google did not accept that code");
          return false;
        }
        toast.success(`Antigravity is signed in on ${machine.name}`);
      }}
    >
      {link ? (
        <a className={buttonVariants({ variant: "outline" })} href={link} target="_blank" rel="noopener noreferrer">
          <ExternalLink /> Open Google sign-in
        </a>
      ) : (
        <p className="text-sm text-muted-foreground">Asking the machine for Google's link…</p>
      )}
      <Field label="Code from Google" htmlFor="code">
        <Input id="code" value={code} onChange={(e) => setCode(e.target.value)} required autoComplete="off" />
      </Field>
    </FormDialog>
  );
}

export function DeleteDialog({ machine, onClose, run }: { machine: Machine; onClose: () => void; run: Runner }) {
  const [confirm, setConfirm] = useState("");
  const [unsaved, setUnsaved] = useState("keep");
  return (
    <FormDialog
      title={`Delete ${machine.name}?`}
      description="Its disk, projects and chats are gone for good."
      submitLabel="Delete machine"
      destructive
      onClose={onClose}
      submit={async () => {
        if (confirm.trim() !== machine.name) {
          toast.error(`Type ${machine.name} exactly to delete it`);
          return false;
        }
        const query = unsaved === "keep" ? "" : `?${unsaved}=1`;
        run(
          machine,
          "Delete",
          async () => {
            const out = await api<{ saved: string | null }>("DELETE", machinePath(machine.name, query));
            if (out.saved) toast.info("Its unsaved work was copied", { description: `In tender's container: ${out.saved}`, duration: Infinity, closeButton: true });
          },
          `${machine.name} was deleted`,
        );
      }}
    >
      <div className="grid gap-1.5">
        <div className="flex items-center gap-1.5">
          <Label htmlFor="confirm" className="inline-flex items-center gap-1.5">
            Type <span className="font-mono">{machine.name}</span>
          </Label>
          <Button type="button" variant="ghost" size="icon-xs" aria-label={`Copy ${machine.name}`} onClick={() => void copyText(machine.name)}>
            <Copy />
          </Button>
          <span className="text-sm font-medium">to confirm</span>
        </div>
        <Input id="confirm" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" autoCapitalize="off" />
      </div>
      <Field label="If an agent is working or it has unpushed work" htmlFor="unsaved">
        <ChoiceSelect
          id="unsaved"
          value={unsaved}
          onValueChange={setUnsaved}
          options={[
            { value: "keep", label: "Keep the machine" },
            { value: "force", label: "Save a copy of the work, then delete" },
            { value: "discard", label: "Delete without checking" },
          ]}
        />
      </Field>
    </FormDialog>
  );
}

export function ForgetAntigravityDialog({ onClose }: { onClose: () => void }) {
  return (
    <FormDialog
      title="Stop sharing the Antigravity sign-in?"
      description="New machines will need their own Google sign-in. Machines that have it keep it."
      submitLabel="Stop sharing"
      onClose={onClose}
      submit={async () => {
        const out = await api<{ forgotten: boolean }>("DELETE", "/signin/antigravity");
        toast.success(out.forgotten ? "New machines no longer get the Antigravity sign-in" : "No Antigravity sign-in was shared");
      }}
    />
  );
}

/** Runs a machine action with progress shown on the machine, then refreshes. */
export type Runner = (machine: Machine, label: string, fn: () => Promise<unknown>, done?: string) => void;
