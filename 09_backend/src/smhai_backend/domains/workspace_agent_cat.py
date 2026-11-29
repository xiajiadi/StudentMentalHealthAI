"""CAT plan authoring through the school asset services and explicit approvals."""

from __future__ import annotations

import csv
import io
import json
import math
import re
from datetime import UTC, datetime
from typing import Literal
from uuid import uuid4

from fastapi import Request
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

from smhai_backend.core.errors import ErrorCode, error
from smhai_backend.core.idempotency import fingerprint
from smhai_backend.core.request_context import current_request_context
from smhai_backend.domains.cat_assets.schemas import (
    ActivationListDto,
    ActivationResponseDto,
    BankWriteResponseDto,
    PlanWriteResponseDto,
    TemplateResponseDto,
)
from smhai_backend.domains.models import Actor, BackendRole

from .workspace_agent import _ensure_run_preview
from .workspace_agent_history import workspace_owner

MAX_CAT_UPLOAD = 240 * 1024
REF = r"^[a-f0-9]{32}$"
_CSV_COLUMNS = {"id", "stem", "model", "a", "thresholds", "options"}
_CSV_ID = re.compile(r"ITEM_[A-Za-z0-9_.-]{1,122}\Z")
_SCHEDULE_FIELDS = ("class_designation", "opens_at", "due_at")


class CatDraftProposal(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    plan_name: str = Field(min_length=1, max_length=100)
    class_designation: str = Field(min_length=1, max_length=128)
    opens_at: AwareDatetime | None = None
    due_at: AwareDatetime
    configuration: Literal["attachment", "school_template"]


class CatDraftAction(BaseModel):
    model_config = ConfigDict(extra="forbid")
    draft_ref: str = Field(pattern=REF)
    schedule_revision: int = Field(default=0, ge=0)


class CatDraftSearch(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    plan_name: str | None = Field(default=None, min_length=1, max_length=100)


class CatScheduleChange(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    draft_ref: str = Field(pattern=REF)
    class_designation: str | None = Field(default=None, min_length=1, max_length=128)
    opens_at: AwareDatetime | None = None
    due_at: AwareDatetime | None = None


class CatScheduleConfirmation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    run_id: str = Field(pattern=REF)
    preview_ref: str = Field(pattern=REF)


class CatHandoffSelection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    handoff_ref: str = Field(pattern=REF)


def _specialist(actor: Actor):
    if actor.role is not BackendRole.PSYCHOLOGICAL_SPECIALIST:
        raise error(ErrorCode.FORBIDDEN, detail="CAT authoring requires a specialist")


def _admin(actor: Actor):
    if actor.role is not BackendRole.ADMIN:
        raise error(ErrorCode.FORBIDDEN, detail="CAT publication requires an administrator")


def _assets(request: Request):
    assets = request.app.state.container.cat_assets
    if assets is None:
        raise error(ErrorCode.DEPENDENCY_UNAVAILABLE, detail="school CAT is unavailable")
    return assets


def _store(request: Request):
    return request.app.state.workspace_history.cat


def _unique_fields(pairs: list[tuple[str, object]]) -> dict:
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("duplicate JSON fields")
    return fields


def _csv_item(row: dict, seen: set[str]) -> dict:
    if set(row) - (_CSV_COLUMNS | {"content"}) or any(
        not isinstance(value, str) for value in row.values()
    ):
        raise ValueError
    identifier, stem = row["id"].strip(), row["stem"].strip()
    item_id = identifier if identifier.startswith("ITEM_") else f"ITEM_{identifier}"
    discrimination = float(row["a"])
    thresholds = json.loads(row["thresholds"])
    options = json.loads(row["options"])
    if (
        not _CSV_ID.fullmatch(item_id) or item_id in seen
        or not 1 <= len(stem) <= 2000 or "\x00" in stem
        or row["model"].strip().upper() != "GRM"
        or not (0 < discrimination <= 10)
        or not isinstance(options, list) or not 2 <= len(options) <= 10
        or any(not isinstance(value, str) or not value.strip() or len(value) > 160
               or "\x00" in value for value in options)
        or len(set(options)) != len(options)
        or not isinstance(thresholds, list) or len(thresholds) != len(options) - 1
        or any(type(value) not in {int, float} or not math.isfinite(value) for value in thresholds)
        or sorted(set(thresholds)) != thresholds
    ):
        raise ValueError
    seen.add(item_id)
    return {
        "item_id": item_id,
        "dimension": "demo_trait",
        "stem": stem,
        "response_type": "likert",
        "response_options": options,
        "scoring": {option: index for index, option in enumerate(options)},
        "model": "GRM",
        "parameters": {"a": discrimination, "thresholds": thresholds},
        "source": "workspace_synthetic_csv",
        "status": "synthetic",
    }


def _csv_document(body: bytearray) -> dict:
    reader = csv.DictReader(io.StringIO(body.decode("utf-8-sig"), newline=""), strict=True)
    header = reader.fieldnames or []
    if len(header) != len(set(header)) or not _CSV_COLUMNS <= set(header) <= (
        _CSV_COLUMNS | {"content"}
    ):
        raise error(ErrorCode.VALIDATION_FAILED, detail="CAT CSV columns are invalid")
    seen: set[str] = set()
    items: list[dict] = []
    for row in reader:
        if len(items) >= 100:
            raise error(ErrorCode.VALIDATION_FAILED, detail="CAT CSV exceeds 100 items")
        try:
            items.append(_csv_item(row, seen))
        except (ValueError, OverflowError, RecursionError):
            raise error(
                ErrorCode.VALIDATION_FAILED, detail=f"CAT CSV record {len(items) + 1} is invalid"
            ) from None
    if not items:
        raise error(ErrorCode.VALIDATION_FAILED, detail="CAT CSV has no items")
    digest = fingerprint(items)[:24]
    return {
        "item_bank_id": f"ITEMBANK_workspace_csv_{digest}",
        "version": f"synthetic.csv.{digest}",
        "instrument_id": "CURRENT_SYNTHETIC_GRM",
        "target_population": "SYNTHETIC_STUDENT_DEMO",
        "measurement_model": "GRM",
        "dimensions": ["demo_trait"],
        "status": "published",
        "metadata": {
            "synthetic": True,
            "intended_use": "engineering_test_only",
            "psychological_interpretation_allowed": False,
        },
        "items": items,
    }


async def upload(request: Request, actor: Actor) -> str:
    _specialist(actor)
    is_csv = request.headers.get("content-type", "").split(";", 1)[0].strip().lower() == "text/csv"
    if is_csv and request.query_params.getlist("synthetic_only") != ["true"]:
        raise error(ErrorCode.VALIDATION_FAILED, detail="CAT CSV needs synthetic confirmation")
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_CAT_UPLOAD:
            raise error(ErrorCode.VALIDATION_FAILED, detail="CAT upload exceeds the size limit")
        body.extend(chunk)
    try:
        value = (
            _csv_document(body) if is_csv
            else json.loads(body.decode("utf-8-sig"), object_pairs_hook=_unique_fields)
        )
        if not isinstance(value, dict):
            raise ValueError
        if "bank_document" in value:
            if set(value) - {"bank_document", "config_document"}:
                raise ValueError
            bank, config = value["bank_document"], value.get("config_document")
        else:
            bank, config = value, None
        if not isinstance(bank, dict) or (config is not None and not isinstance(config, dict)):
            raise ValueError
        metadata = bank.get("metadata")
        if (
            bank.get("measurement_model") != "GRM"
            or not isinstance(metadata, dict)
            or metadata.get("synthetic") is not True
            or metadata.get("intended_use") != "engineering_test_only"
            or metadata.get("psychological_interpretation_allowed") is not False
        ):
            raise ValueError
        document = {"bank_document": bank, "config_document": config}
        # Reject non-finite numbers and any JSON input too deep to normalize.
        encoded = json.dumps(
            document, ensure_ascii=False, allow_nan=False, separators=(",", ":")
        ).encode("utf-8")
        if is_csv and len(encoded) > MAX_CAT_UPLOAD:
            raise error(ErrorCode.VALIDATION_FAILED, detail="CAT CSV exceeds normalized size limit")
    except (ValueError, RecursionError, csv.Error):
        detail = (
            "CAT CSV could not be read"
            if is_csv else "Expected a synthetic school GRM JSON document"
        )
        raise error(
            ErrorCode.VALIDATION_FAILED, detail=detail,
        ) from None
    return _store(request).upload(workspace_owner(actor), document)


async def inspect(request: Request, actor: Actor, attachment_ref: str):
    _specialist(actor)
    _, document = _store(request).attachment(workspace_owner(actor), attachment_ref)
    validated = await _assets(request).validate_documents(
        actor, document["bank_document"], config_document=document["config_document"]
    )
    summary = {
        "item_count": validated.item_count,
        "dimension_count": validated.dimension_count,
        "attachment_has_config": document["config_document"] is not None,
        "engineering_only": True,
    }
    return {"kind": "cat_inspection", **summary}, summary


def _draft_view(ref: str, state: str, data: dict) -> dict:
    return {
        "kind": "cat_draft",
        "draft_ref": ref,
        "state": state,
        "schedule_revision": data.get("schedule_revision", 0),
        **{
            key: data[key]
            for key in (
                "plan_name",
                "class_designation",
                "opens_at",
                "due_at",
                "configuration",
                "item_count",
                "min_items",
                "max_items",
            )
        },
    }


async def prepare(
    request: Request, actor: Actor, proposal: CatDraftProposal, attachment_ref: str
):
    _specialist(actor)
    owner = workspace_owner(actor)
    store = _store(request)
    ref, document = store.attachment(owner, attachment_ref)
    bank = document["bank_document"]
    if proposal.due_at <= max(
        datetime.now(UTC), proposal.opens_at or datetime.min.replace(tzinfo=UTC)
    ):
        raise error(ErrorCode.VALIDATION_FAILED, detail="CAT draft deadline must follow opening")
    assets = _assets(request)
    config = document["config_document"]
    if proposal.configuration == "school_template":
        config = TemplateResponseDto.model_validate(await assets.template(actor)).config_document
    if config is None:
        raise error(ErrorCode.VALIDATION_FAILED, detail="CAT configuration is missing")
    validated = await assets.validate_documents(actor, bank, config_document=config)
    config = validated.config_document
    if config is None:
        raise error(
            ErrorCode.DEPENDENCY_INVALID_RESPONSE, detail="CAT configuration was not validated"
        )
    data = {
        **proposal.model_dump(mode="json"),
        "attachment": ref,
        "config_document": config,
        "item_count": validated.item_count,
        "min_items": config["min_items"],
        "max_items": config["max_items"],
    }
    draft_ref = fingerprint({"owner": owner, "draft": data})[:32]
    if data["opens_at"] is None:
        data["opens_at"] = datetime.now(UTC).isoformat()
    state, data = store.create_draft(draft_ref, owner, actor.school_ref, data)
    return _draft_view(draft_ref, state, data), {
        "draft_ref": draft_ref,
        "state": state,
        "item_count": data["item_count"],
        "due_at": data["due_at"],
        "needs_confirmation": state == "PREVIEW",
    }


def _idempotency(owner: str, action: str, ref: str, payload: dict):
    return (
        f"workspace-cat-{action}-{ref}",
        fingerprint(payload),
        fingerprint({"owner": owner, "action": action}),
    )


async def save(request: Request, actor: Actor, draft_ref: str) -> dict:
    _specialist(actor)
    store = _store(request)
    owner = workspace_owner(actor)
    state, data = store.draft(owner, draft_ref)
    if state != "PREVIEW":
        return _draft_view(draft_ref, state, data)
    if datetime.fromisoformat(data["due_at"]) <= datetime.now(UTC):
        raise error(ErrorCode.WORKFLOW_CONFLICT, detail="CAT draft deadline has passed")
    _, document = store.attachment(owner, data["attachment"])
    bank = document["bank_document"]
    assets = _assets(request)
    context = current_request_context(request)
    bank_input = {
        "display_name": f"智能体题库 {fingerprint(bank)[:12]}",
        "bank_document": bank,
    }
    bank_result = BankWriteResponseDto.model_validate(
        await assets.create_bank(
            actor,
            payload=bank_input,
            idempotency=_idempotency(owner, "bank", fingerprint(bank)[:32], bank_input),
            trace_id=context.trace_id,
        )
    )
    plan_input = {
        "display_name": data["plan_name"],
        "bank_version_ref": bank_result.version_ref,
        "config_document": data["config_document"],
    }
    plan = PlanWriteResponseDto.model_validate(
        await assets.create_plan(
            actor,
            payload=plan_input,
            idempotency=_idempotency(owner, "plan", draft_ref, plan_input),
            trace_id=context.trace_id,
        )
    )
    data.pop("config_document")
    data.pop("attachment")
    data.update(plan_version_ref=plan.version_ref, bank_version_ref=bank_result.version_ref)
    state, data = store.advance(owner, draft_ref, "PREVIEW", "SAVED", data)
    return _draft_view(draft_ref, state, data)


async def approve(
    request: Request, actor: Actor, draft_ref: str, schedule_revision: int = 0
) -> dict:
    _specialist(actor)
    store = _store(request)
    async with store.draft_lock(draft_ref):
        return await _approve(request, actor, draft_ref, schedule_revision)


async def _approve(request: Request, actor: Actor, draft_ref: str, schedule_revision: int):
    store = _store(request)
    owner = workspace_owner(actor)
    state, data = store.draft(owner, draft_ref)
    if data.get("schedule_revision", 0) != schedule_revision:
        raise error(ErrorCode.WORKFLOW_CONFLICT, detail="CAT draft schedule changed")
    if state == "PREVIEW":
        raise error(ErrorCode.WORKFLOW_CONFLICT, detail="Save the CAT plan before approving")
    if state in {"APPROVED", "PUBLISHED"}:
        return _draft_view(draft_ref, state, data)
    if datetime.fromisoformat(data["due_at"]) <= datetime.now(UTC):
        raise error(ErrorCode.WORKFLOW_CONFLICT, detail="CAT handoff deadline has passed")
    result = ActivationResponseDto.model_validate(
        await _assets(request).create_activation(
            actor,
            data["plan_version_ref"],
            payload={},
            idempotency=_idempotency(owner, "activation", draft_ref, {}),
            trace_id=current_request_context(request).trace_id,
        )
    )
    if (
        result.activation.bank_version_ref != data["bank_version_ref"]
        or result.activation.plan_version_ref != data["plan_version_ref"]
        or result.activation.status != "ACTIVE"
    ):
        raise error(ErrorCode.DEPENDENCY_INVALID_RESPONSE, detail="CAT approval version mismatch")
    data["activation_ref"] = result.activation.activation_ref
    state, data = store.advance(owner, draft_ref, "SAVED", "APPROVED", data)
    return _draft_view(draft_ref, state, data)


def drafts(request: Request, actor: Actor, plan_name: str | None = None):
    _specialist(actor)
    rows = _store(request).specialist_drafts(workspace_owner(actor), plan_name=plan_name)
    return (
        {
            "kind": "cat_drafts",
            "drafts": [_draft_view(ref, state, data) for ref, state, data in rows],
        },
        {"drafts": [{"draft_ref": ref, "state": state} for ref, state, _ in rows]},
    )


def _schedule(data: dict) -> dict:
    return {key: data[key] for key in _SCHEDULE_FIELDS}


def _check_schedule(data: dict) -> None:
    opens = datetime.fromisoformat(data["opens_at"])
    due = datetime.fromisoformat(data["due_at"])
    if due <= max(opens, datetime.now(UTC)):
        raise error(ErrorCode.VALIDATION_FAILED, detail="CAT deadline must follow opening")


def preview_schedule(request: Request, actor: Actor, change: CatScheduleChange):
    _specialist(actor)
    state, data = _store(request).draft(workspace_owner(actor), change.draft_ref)
    if state != "SAVED":
        raise error(
            ErrorCode.WORKFLOW_CONFLICT, detail="CAT schedule can be edited before approval"
        )
    before = _schedule(data)
    updates = change.model_dump(mode="json", exclude_none=True, exclude={"draft_ref"})
    proposed = {**before, **updates}
    if proposed == before:
        raise error(ErrorCode.VALIDATION_FAILED, detail="CAT schedule is unchanged")
    _check_schedule(proposed)
    return {
        "kind": "cat_schedule_preview",
        "preview_ref": uuid4().hex,
        "draft_ref": change.draft_ref,
        "plan_name": data["plan_name"],
        "schedule_revision": data.get("schedule_revision", 0),
        "before": before,
        "proposed": proposed,
    }, {"confirmation_required": True, "draft_ref": change.draft_ref}


def _schedule_preview_status(view: dict, data: dict, state: str) -> str:
    if data.get("schedule_preview") == view["preview_ref"]:
        return "confirmed"
    if state != "SAVED" or data.get("schedule_revision", 0) != view["schedule_revision"]:
        return "stale"
    return "pending"


def refresh_draft_views(request: Request, actor: Actor, events: list[dict]) -> None:
    views = [(event, event.get("view", {})) for event in events]
    refs = set()
    for _, view in views:
        if view.get("kind") in {"cat_draft", "cat_schedule_preview"}:
            refs.add(view["draft_ref"])
        elif view.get("kind") == "cat_drafts":
            refs.update(draft["draft_ref"] for draft in view["drafts"])
    current = {
        ref: (state, data) for ref, state, data in _store(request).specialist_drafts(
            workspace_owner(actor), refs,
        )
    }
    drafts_by_ref = {
        ref: _draft_view(ref, state, data) for ref, (state, data) in current.items()
    }
    for event, view in views:
        kind = view.get("kind")
        if kind == "cat_draft":
            event["view"] = drafts_by_ref.get(view["draft_ref"], view)
        elif kind == "cat_drafts":
            view["drafts"] = [
                drafts_by_ref.get(draft["draft_ref"], draft) for draft in view["drafts"]
            ]
        elif kind == "cat_schedule_preview":
            state, data = current.get(view["draft_ref"], ("MISSING", {}))
            view["status"] = _schedule_preview_status(view, data, state)


async def confirm_schedule(request: Request, actor: Actor, payload: CatScheduleConfirmation):
    _specialist(actor)
    history = request.app.state.workspace_history
    owner = workspace_owner(actor)
    events, _, _ = history.read(owner)
    view = next((
        event["view"] for event in events or []
        if event["run_id"] == payload.run_id and event["type"] == "tool_result"
        and event["view"].get("preview_ref") == payload.preview_ref
        and event["view"]["kind"] == "cat_schedule_preview"
    ), None)
    conflict = error(ErrorCode.WORKFLOW_CONFLICT, detail="CAT schedule preview is inactive")
    if view is None:
        raise conflict
    store = history.cat
    ref = view["draft_ref"]
    async with store.draft_lock(ref):
        state, data = store.draft(owner, ref)
        status = _schedule_preview_status(view, data, state)
        if status == "confirmed":
            return _draft_view(ref, state, data)
        if status != "pending":
            raise conflict
        _ensure_run_preview(request, actor, payload.run_id)
        _check_schedule(view["proposed"])
        data.update(
            **view["proposed"],
            schedule_revision=view["schedule_revision"] + 1,
            schedule_preview=payload.preview_ref,
        )
        state, data = store.advance(owner, ref, "SAVED", "SAVED", data)
        return _draft_view(ref, state, data)


def handoffs(request: Request, actor: Actor):
    _admin(actor)
    rows = _store(request).handoffs(actor.school_ref)
    return (
        {
            "kind": "cat_handoffs",
            "drafts": [_draft_view(ref, "APPROVED", data) for ref, data in rows],
        },
        {"handoffs": [{"handoff_ref": ref, "due_at": data["due_at"]} for ref, data in rows]},
    )


async def authorized_handoff(
    request: Request, actor: Actor, handoff_ref: str, *, replay: bool = False
) -> dict:
    _admin(actor)
    rows = _store(request).handoffs(actor.school_ref, handoff_ref)
    if len(rows) != 1:
        raise error(ErrorCode.RESOURCE_NOT_FOUND, detail="CAT handoff unavailable")
    _, handoff = rows[0]
    if handoff.get("published_task_ref"):
        if replay:
            return handoff
        raise error(ErrorCode.WORKFLOW_CONFLICT, detail="CAT handoff was already published")
    assets = _assets(request)
    for skip in range(0, 1000, 100):
        approvals = ActivationListDto.model_validate(
            await assets.list_activations(actor, limit=100, skip=skip)
        )
        for approval in approvals.items:
            if (
                approval.activation_ref == handoff["activation_ref"]
                and approval.plan_version_ref == handoff["plan_version_ref"]
                and approval.bank_version_ref == handoff["bank_version_ref"]
                and approval.status == "ACTIVE"
            ):
                return handoff
        if not approvals.has_more:
            break
    raise error(ErrorCode.WORKFLOW_CONFLICT, detail="CAT plan approval is no longer available")
