# Design Document Index

Runtime instructions are governed by the [skill directory](../.agents/skills/roundtable-work/SKILL.md); the documents here explain why the design is the way it is, and which parts are not yet implemented. Each concept is fully defined only in its "authoritative document"; other documents refer to it.

| Topic | Authoritative document | Related |
| --- | --- | --- |
| Target architecture for the 7x24 loop: inbox, timers, pipeline, completion tiers, outbox, approvals, cutover | [Architecture](architecture.md) | [Operator guide](operator-guide.md) · [12 Events and Memory](12-events-and-memory.md) |
| Self-supervision: intervention ledger, MTBI, liveness, governor, self-sourced backlog, default ask policy, stages to an observer-only assistant | [Self-supervision](self-supervision.md) | [Architecture](architecture.md) · [Supervisor heartbeat](supervisor.md) |
| Autonomy benchmark: measurable sub-metrics for unsupervised, self-loop, self-iteration and self-decision, levels 0-5, scoring, anti-gaming and regression rules | [Autonomy benchmark](autonomy-benchmark.md) | [Self-supervision](self-supervision.md) |
| Runners, permissions, idempotency and recovery | [05 Execution and Safety](05-execution-and-safety.md) | — |
| Role-to-model routing table, validation, prompt facts, gate models | [17 Model Routing](17-model-routing.md) | [05 Execution and Safety](05-execution-and-safety.md) |
| Installation and configuration | [SETUP](../SETUP.md) | — |
| Running rtd 7x24: cloud server, macOS, Docker | [Deploy](deploy.md) | [Operator guide](operator-guide.md) · [Supervisor heartbeat](supervisor.md) |
| Project contracts and invariants, identity-key rules (cite by path and section) | [Project contracts](project-contracts.md) | — |
| Operating the runtime: shadow run, heartbeat, pause, rollback, proposals, merge risk, owner-only steps | [Operator guide](operator-guide.md) | [Supervisor heartbeat](supervisor.md) |

## Practice Records

- [Field cases](cases/README.md): anonymized records of real iterations (self-loop and downstream projects), with quantified findings and follow-ups.
