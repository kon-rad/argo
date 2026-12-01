# Model floors: an optional check on which model an agent runs

Status: **optional, off by default** - a vault-side check in the org compiler (`.agents/org/compile.py`, `routing_config.py`). The engine's own `secondbrain org compile` does not run it. You can run a full company without ever turning it on.

A model floor is a rule about the least capable model an agent may be pinned to, given what the agent is allowed to do. The check reads each agent's `capabilities` and `model` in [org.yaml](org-yaml.md), looks the model up in `models.yaml`, and reports an agent that breaks a floor. It only reports. It never changes a model or blocks a run.

## The setting

One key in `.agents/org/config/routing.yaml`:

```yaml
enforce_model_floors: warn
```

| Value | What `compile.py check` does with a floor finding |
|---|---|
| absent, `null` or `off` | Nothing. The check is skipped. This is the default |
| `warn` | Prints each finding as `model floor: ...` under warnings. Exit code stays 0 |
| `error` | Counts each finding as an error. Exit code is 1, and `compile.py` refuses to write the import document |

Any other value is an error: `routing.yaml: enforce_model_floors 'x' is not one of off, warn, error`.

## What counts as a floor finding

| Rule | Example finding |
|---|---|
| An agent with the `code` capability is pinned to a model with `can_code: false` | `agents.dax: has the code capability but is pinned to qwen..., which is can_code: false` |
| An agent with `merge` or `deploy` is pinned to a model below tier `t3` | `agents.rune: has the merge capability, which needs tier t3; sonnet is t2` |
| An agent with `merge` or `deploy` is pinned to a local model (`local: true`) | `agents.rune: merge or deploy on a local model (...)` |

Tiers (`t0` to `t3`) and `can_code` come from `models.yaml`; every model there has a `tier`, a `provider` and a `can_code` flag. The tier names and what each is for are in `routing.yaml` under `tiers`. The `merge` and `deploy` floors are fixed to `t3` in the compiler (`TOP_TIER_CAPS` in `routing_config.py`); the `floors:` block in `routing.yaml` feeds the engine's router and does not change this check.

## How to use it

1. Decide whether you want it. Turn it on if several people edit `org.yaml` and you want a guard against pinning a merge-capable agent to a small or local model. Leave it off if you choose models deliberately and a warning would be noise.
2. Add the key to `routing.yaml`: start with `warn`.
3. Run `python3 .agents/org/compile.py check`. Findings appear under `warnings (paths missing on this machine, model floors)`.
4. Fix each one by changing the agent's `model:` in `agents/<name>.yaml`, or by moving the agent's capability to another agent. Raising a model's `tier` in `models.yaml` to silence a finding is allowed, but then the tier no longer means what it says.
5. Once the check is clean and stays clean, change `warn` to `error` so a regression fails the check.
6. To turn it off again, delete the key or set `off`.

The generated org overview page lists the findings under "Violations" when the check is on, and "None." when it is off.

## Not covered

- The router's own floors (`floors:` in `routing.yaml`, such as `coding_default: t2`) decide which tier a card needs. They are a separate mechanism and are not affected by this setting.
- The engine's TypeScript compiler (`secondbrain org compile`) does not read `routing.yaml`, so it never reports floors.

See also: [org.yaml reference](org-yaml.md), [configuration](configuration.md).
