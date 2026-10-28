"""Generate the Phase 0 synthetic knowledge-validation corpus.

The generated material is intentionally fictional and independent of the product
implementation.  The manifest lives outside the runtime fixture directory so a
knowledge-library scan cannot mistake gold expectations for source material.
"""

from __future__ import annotations

import json
import math
import shutil
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont
from pypdf import PdfReader
from reportlab.lib.colors import HexColor
from reportlab.lib.pagesizes import A4, landscape
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas


ROOT = Path(__file__).resolve().parent.parent
FIXTURE_ROOT = ROOT / "examples" / "knowledge-validation"
MATERIAL_ROOT = FIXTURE_ROOT / "materials"
PDF_ROOT = FIXTURE_ROOT / "pdf"
MANIFEST_PATH = ROOT / "examples" / "knowledge-validation-cases.json"
TMP_ROOT = ROOT / "tmp" / "knowledge-validation"
FONT_PATH = Path("/Library/Fonts/Arial Unicode.ttf")
FONT_NAME = "OneOmiKnowledge"


TEXT_DOCS: dict[str, str] = {
    "materials/aurora-tidal-mapping.md": """# Tidal Mapping in Aurora Estuaries

## 1. Why the map was made

The coastal stations of Aurora record the time that a mudflat remains exposed after each spring tide. The research group wanted a compact way to compare shorelines without treating the comparison as a prediction.

## 2. Definition

The tidal memory index is the ratio of a mudflat's observed recovery time to the median recovery time at the same station during the previous five spring tides. A value above 1 means recovery was slower than that local baseline.

## 3. Conditions and range

The index is meaningful only when the station, tide class, and sediment grade stay the same. It describes a recent comparison; it does not forecast the next tide and it cannot compare an estuary with a different sediment grade.

## 4. A later counterexample

In the North Reed inlet, a storm moved a new layer of sand across the sensor bed. The index rose to 1.8 even though the reed roots had recovered normally. The group therefore treats a changed sediment grade as a confounder, not as evidence of slower biological recovery.

## 5. Practical conclusion

Use the index to flag a local change for inspection. Do not use it as a universal health score for every estuary.
""",
    "materials/helios-canopy-protocol.md": """# Helios Canopy Trial Protocol

## 1. The proposed signal

Helios gardeners use a canopy echo, the difference between the evening leaf temperature and the temperature of an adjacent shaded reference tile. A positive echo can signal that a canopy is losing water faster than the reference surface.

## 2. The required control

The signal is interpretable only after the reference tile has been wetted for the same duration as the test bed. Without that matched wetting step, the tile may be warmer for reasons unrelated to the canopy.

## 3. What the signal does not establish

A positive canopy echo is a prompt to inspect irrigation and roots. It is not proof that drought caused the plant's decline, and it is not a reliable measure during a heat-lamp calibration run.

## 4. Field exception

The September trial produced a positive echo beside a healthy canopy because a pale fungal film covered the reference tile. The log records this as a reference-surface failure. The observation cannot be used to claim that every positive echo shows water loss.

## 5. Reporting rule

Reports must state the wetting match, the calibration state, and any surface contamination before interpreting the signal.
""",
    "materials/quiet-harbor-crop.txt": """Quiet Harbor Crop Exchange

The harbor cooperative calls its salinity warning line the 回潮阈值 (return-tide threshold). It is defined as the chloride concentration at which a seedling bed needs a fresh-water rinse within twenty-four hours. The threshold is a warning line, not a harvest guarantee.

In English notes, the same rule is written as: The return-tide threshold marks required intervention; it does not predict crop yield. A bed below the threshold can still fail if the drainage channels are blocked.

适用范围：这个阈值只适用于已经校准的浅床传感器，不能把深床读数直接当作浅床读数。没有排水沟的盐碱棚，即使读数低于阈值，也不属于“安全通过”。

The 18-B plot illustrates the negative case. Its sensor stayed below the warning line, but a blocked drain left salt pooled below the sampling depth. The crop failed after three days. The committee kept the threshold as an intervention trigger and rejected the claim that it guarantees a good harvest.
""",
    "materials/orchid-weir-governance.md": """# Orchid Weir Allocation Notes

## The rule

The Orchid Weir council allocates stored water by measured root-zone need, not by the acreage of a holding. A holding may receive an emergency allotment only when its root-zone reading is below 18 units for two consecutive readings.

## The boundary

This rule applies to the winter storage pool. It does not apply to spring flood releases, which are governed by a separate safety order. The council also does not infer root-zone need from the market value of a crop.

## The mistaken summary

A meeting note said that larger farms receive more water because they own more land. That sentence reverses the rule: acreage can affect the amount requested, but it is not the allocation criterion.

## Why the boundary matters

During the spring flood of Year 9, the council released water to protect the downstream bridge even though no holding met the winter emergency condition. Treating that release as an ordinary allotment would make the winter rule appear broader than it is.
""",
    "materials/ember-route-transport.md": """# Ember Route Freight Study

The Ember Route team compared delivery delays with the number of relay depots on a route. A first chart showed that routes with more depots had longer delays.

The study does not conclude that depots cause delay. Long mountain routes were assigned more depots and also had steeper climbs, so route length and grade are confounders. The direction supported by the design is that difficult routes prompted operators to add depots; the observed association cannot by itself establish the reverse causal story.

On the short plateau route, adding a temporary depot reduced the average handoff delay from 42 minutes to 29 minutes. That intervention is compatible with a depot helping under a controlled route, but it does not erase the confounding in the first chart.

The report therefore separates an operational result from a causal claim: a depot can shorten a handoff in the tested setting, while the original association is not evidence that every additional depot creates delay.
""",
    "materials/blue-marsh-ecology.md": """# Blue Marsh Reed Recovery

## Overview

The Blue Marsh team studied reed recovery after a winter ice sheet. The project combines a measurement rule, a habitat comparison, and a management recommendation.

## Measurement rule

Recovery is counted when a marked stem has produced two new leaves for seven consecutive days. A green shoot seen once is an observation, not a recovered stem.

## Habitat comparison

Reeds beside the east sluice recovered sooner than reeds in the open basin. The difference disappeared after the team adjusted for water depth, so the report does not claim that the sluice itself caused faster growth.

## Management recommendation

Managers should keep a shallow refuge strip closed to foot traffic until the seven-day criterion is met. The refuge protects new stems while the measurement remains incomplete.

## Final finding

The study supports a cautious monitoring rule and a temporary access restriction. It does not support a general claim that all green shoots indicate recovery or that the east sluice is a universal treatment.
""",
    "materials/vesper-medicine-overview.md": """# Vesper Moss Cooling Extract

The fictional Vesper moss extract was studied as a cooling aid for kiln workers. In the controlled trial, a low dose reduced reported heat discomfort during a two-hour shift when workers also drank the scheduled water ration.

The trial measured discomfort, not core temperature or injury prevention. The authors call the result a short-term comfort signal and do not claim that the extract makes high-heat work safe.

The dose used in the trial was 12 drops diluted in 300 milliliters of water. The protocol excluded workers taking the blue-thorn anticoagulant because the interaction had not been tested.
""",
    "materials/vesper-medicine-fieldnotes.md": """# Vesper Moss Field Notes

The kiln crew's field notes add two conditions to the Vesper trial. Several workers skipped the scheduled water ration on the third day, and the extract did not prevent dizziness in that group. The notes also record that the trial's comfort survey was completed immediately after the shift, not the next morning.

The field supervisor recommends describing the extract as a limited comfort aid under the tested hydration schedule. The notes provide no evidence about long-term safety, core temperature, or the untested anticoagulant interaction.
""",
    "materials/kalpa-reservoir-plan.md": """# Kalpa Reservoir Operating Plan

The Kalpa plan proposes releasing 14 percent of stored water before the dry season. Its model assumes that the upstream snowpack remains above the twenty-year median and that the three western gauges report within two days of one another.

Under those assumptions, the plan estimates that the lower terraces can keep a minimum flow of 6 units through the dry season. The plan describes this as a planning estimate, not a guarantee.

The plan's safety section says that any gauge disagreement above 9 percent pauses the release schedule until the readings are reviewed.
""",
    "materials/kalpa-reservoir-audit.md": """# Kalpa Reservoir Independent Audit

The independent audit reviewed the same 14 percent release proposal. It found that the western gauges disagreed by 13 percent during the only dry-season rehearsal. The snowpack was also below the stated median.

The audit therefore rejects the plan's 6-unit minimum-flow estimate for the rehearsal conditions. It does not say that the plan's model is invalid under its own assumptions; it says those assumptions were not met in the observed run.

The audit recommends a staged release and a new review when all three gauges are within the stated tolerance.
""",
    "materials/amber-archive.md": """# Amber Archive Cataloging Note

The Amber Archive uses a two-pass catalog for fragile map sheets. In the first pass, a conservator records a sheet's physical state without unfolding it. In the second pass, a flat scan is made only after the hinge has passed a flex test.

The two-pass order reduces handling risk. It does not make a brittle hinge safe, and it does not authorize scanning every sheet. The cataloger must record a failed flex test and keep the sheet in the first-pass queue.

The note uses the phrase “a flat scan follows a passed flex test” as a sequence rule, not as a claim that scanning causes preservation.
""",
    "materials/amber-archive-copy.md": """# Amber Archive Cataloging Note

The Amber Archive uses a two-pass catalog for fragile map sheets. In the first pass, a conservator records a sheet's physical state without unfolding it. In the second pass, a flat scan is made only after the hinge has passed a flex test.

The two-pass order reduces handling risk. It does not make a brittle hinge safe, and it does not authorize scanning every sheet. The cataloger must record a failed flex test and keep the sheet in the first-pass queue.

The note uses the phrase “a flat scan follows a passed flex test” as a sequence rule, not as a claim that scanning causes preservation.
""",
    "materials/amber-tea-note.md": """# Amber Tea Room Menu

The Amber Tea Room steeps pale leaves for four minutes before adding a citrus peel. The menu calls the resulting drink bright and dry. Nothing in the menu concerns archive cataloging, map sheets, or hinge tests.
""",
    "materials/mint-signal-v1.md": """# Mint Signal Field Note, Revision 1

The mint signal is the difference between the dawn conductivity of a wetland probe and the reading from a dry reference coil. Revision 1 says a value above 0.7 is a prompt to inspect the probe and nearby salt crust.

The note warns that the value is not a vegetation index and that the threshold was calibrated on five shallow beds during early summer.
""",
    "materials/mint-signal-v2.md": """# Mint Signal Field Note, Revision 2

Revision 2 keeps the same signal definition but changes the operating rule. A value above 0.9 is now a prompt to inspect the probe and nearby salt crust after the calibration run is complete.

The earlier 0.7 threshold belonged to the five-bed early-summer calibration and is retired for new surveys. The signal remains a probe check, not a vegetation index.
""",
    "materials/long-article-dustline.md": """# Dustline Observatory: Three Ways to Read a Dry Valley

## A. The question

Dustline observers record how often a valley's surface becomes electrically charged during dry wind. The report asks whether a charge reading can stand in for airborne dust exposure.

## B. The measurement

The charge reading is a surface warning. It is reliable only when the sensor film is intact and the wind has remained above 12 knots for at least ten minutes. A reading below the warning line is not a proof that no dust is present.

## C. The comparison

Valleys with pale stone showed more charge than valleys with dark stone because the pale stone reflected the calibration lamp differently. After recalibration, the apparent valley difference narrowed. The report does not treat stone color as evidence of dust exposure.

## D. The management advice

The observatory recommends placing a second sensor at breathing height before using a charge reading to schedule respirator checks. The surface sensor alone cannot estimate a worker's inhaled dose.

## E. Closing claim

Charge readings are useful for deciding when to inspect a site, but they are not a substitute for an exposure measurement. Sensor condition, wind duration, and measurement height remain necessary qualifiers.
""",
    "materials/repeated-saying-a.md": """# Cedar Bell Workshop Memo

The cedar bell workshop says: “A quiet kiln needs a dry vent.” In this memo, the sentence means that a kiln's vent must be dry before a quiet firing can be interpreted as stable. A quiet firing alone does not prove that the clay was evenly heated.

The memo's test is to log vent humidity before comparing firing noise.
""",
    "materials/repeated-saying-b.md": """# Cedar Bell Safety Card

The safety card repeats: “A quiet kiln needs a dry vent.” It adds that the sentence is a precondition for interpreting the noise check, not a guarantee of a good firing. If the vent is dry but the temperature probe is loose, the check remains inconclusive.
""",
    "materials/partial-index/processed-notes.md": """# Processed Notes on the Nacre Orchard

The processed orchard notes define a bloom window as the interval from the first open flower to the last day on which a pollinator visit was recorded. The notes warn that a bloom window is an observation interval, not a measure of fruit quality.

The index contains this note and its page-level headings. It does not contain the orchard's later yield table.
""",
    "materials/partial-index/not-yet-processed.md": """# Nacre Orchard Yield Ledger

The yield ledger reports that the north block produced fewer fruit despite a long bloom window. The ledger attributes the shortfall provisionally to a late frost and says the frost record still needs checking against the field notebook.
""",
    "materials/long-sequence/part-01.md": """# Rimeglass Transit Notes, Part One

Rimeglass operators call a route stable only when the average wheel slip stays below 3 percent for five consecutive runs. A single smooth run is an observation, not stability.

The route is tested with the standard load and the north-facing sensor. The first part of the notes describes setup and the stability definition.
""",
    "materials/long-sequence/part-02.md": """# Rimeglass Transit Notes, Part Two

The middle runs show that wheel slip fell after operators warmed the axle seals. The change is compatible with a seal effect, but the notes do not isolate seal temperature from the route's shorter winter schedule.

The operators therefore record an operational improvement while keeping the causal explanation provisional.
""",
    "materials/long-sequence/part-03.md": """# Rimeglass Transit Notes, Part Three

The final runs include a failed test: the route stayed below 3 percent slip for four runs, then crossed 5 percent when the standard load was replaced with an empty cart. The stability rule requires five consecutive standard-load runs.

The notes conclude that the route was not yet certified stable at the end of the observation period.
""",
    "materials/meridian-seed.md": """# Meridian Seed Vault Note

The Meridian vault calls a seed lot dormant only after its moisture remains below 8 percent for ten days and its germination sample stays below 2 percent. A cool room by itself does not establish dormancy.

The note says dormancy is a storage classification, not a claim that the lot is dead or unusable. Lots with a broken humidity log remain unclassified.

In the east cabinet, a lot met the temperature target but exceeded 8 percent moisture on day seven. The curator kept it out of the dormant group.
""",
    "materials/field-radio.md": """# Field Radio Relay Brief

A relay is called clear when a test packet arrives with no checksum error after the antenna has been aligned to the marked bearing. “Clear” means the packet passed this test; it does not mean every message will arrive or that the valley has no interference.

The south ridge looked clear during a calm hour, but a rotating crane later caused packet loss. The brief uses this example to reject the claim that a clear test proves a permanently clear channel.
""",
    "materials/slowglass.md": """# Slowglass Furnace Log

The furnace log compares cooling time with the number of insulation layers. Larger batches used more layers and also took longer to cool, so the raw association does not show that insulation caused the delay.

When the same batch size was held constant, adding one layer reduced the wall temperature faster in the tested furnace. The log treats this as a controlled operational observation and keeps the broad causal claim open.
""",
    "materials/saffron-lake-overview.md": """# Saffron Lake Algae Survey

The Saffron Lake survey uses a blue shimmer score to flag possible surface algae. A score above 6 is an inspection trigger when the water is calm and the sensor is clean. The score does not identify the algae species.

The survey measured surface appearance and did not measure toxin concentration.
""",
    "materials/saffron-lake-methods.md": """# Saffron Lake Methods Addendum

The methods addendum records that wind above 14 knots can suppress the blue shimmer even when algae remain below the surface. Samples from the east inlet also showed that the score can exceed 6 because of harmless mineral film.

The addendum therefore limits the trigger to calm, clean-sensor observations and requires a sample before any health claim.
""",
    "materials/porcelain-signal.md": """# Porcelain Signal Proposal

The Porcelain Signal proposal estimates that a 20-minute warm-up prevents false amber alarms in the kiln monitor. The estimate assumes the thermistor is seated and the kiln door remains closed.

The proposal calls the estimate a design target, not a validated guarantee.
""",
    "materials/porcelain-signal-review.md": """# Porcelain Signal Review

The review found false amber alarms after a 20-minute warm-up when the thermistor was loose. It rejects the guarantee wording for that condition, while leaving the design target intact for a seated thermistor and closed door.

The review recommends logging sensor seating before treating the warm-up target as satisfied.
""",
    "materials/dawn-cooperative.md": """# Dawn Cooperative Ledger Rule

The Dawn Cooperative records a member's reserve as eligible for matching only after two independent receipts agree within one unit. A handwritten total without the second receipt remains provisional.

The rule protects the matching pool from a single copied number. It does not say that every receipt is authentic or that a matched reserve can never be corrected.
""",
    "materials/dawn-cooperative-distractor.md": """# Dawn Cooperative Kitchen Note

The Dawn kitchen keeps a sour starter at room temperature for six hours before baking. The note discusses flavor and timing; it does not define reserve matching or receipt checks.
""",
    "materials/cinder-rail.md": """# Cinder Rail Brake Trial

The Cinder Rail team calls a brake response repeatable when four tests at the same load fall within a two-unit spread. A single short stop cannot establish repeatability.

The trial observed shorter stops after a pad change, but a wet rail made the fifth test incomparable. The report keeps the pad effect provisional until the load and rail condition are matched.
""",
    "materials/velvet-plain.md": """# Velvet Plain Soil Note

The Velvet Plain note defines a dry plot as one whose root-zone moisture stays below 11 percent for three readings. It warns that a dry surface does not prove a dry root zone.

The south plot had a cracked surface but a moist root zone after an underground seep. The agronomist therefore rejected the claim that surface cracks alone classify a plot as dry.
""",
}


def evidence(
    sourcepath: str,
    quote: str,
    role: str,
    critical: bool,
    *,
    page: int | None = None,
    section: str | None = None,
    source: str = "current",
    expected_availability: str = "retrievable",
) -> dict:
    item = {
        "sourcepath": sourcepath,
        "page": page,
        "quote": quote,
        "role": role,
        "critical": critical,
        "source": source,
        "expectedAvailability": expected_availability,
    }
    if section:
        item["section"] = section
    return item


def case(
    case_id: str,
    title: str,
    sourcepath: str,
    mode: str,
    understanding: str,
    expected_checks: dict,
    required_evidence: list[dict],
    split: str,
    *,
    selectionquote: str | None = None,
    knowledge_paths: list[str] | None = None,
    runtime_setup: dict | None = None,
) -> dict:
    item = {
        "case_id": case_id,
        "title": title,
        "sourcepath": sourcepath,
        "mode": mode,
        "understanding": understanding,
        "expected_checks": expected_checks,
        "required_evidence": required_evidence,
        "critical_evidence": [item.copy() for item in required_evidence if item["critical"]],
        "split": split,
    }
    if selectionquote is not None:
        item["selectionquote"] = selectionquote
    if knowledge_paths:
        item["knowledge_paths"] = knowledge_paths
    if runtime_setup:
        item["runtimeSetup"] = runtime_setup
    return item


def check(verdict: str, findings: list[str], *, limitations: list[str] | None = None, coverage: str = "complete") -> dict:
    return {
        "verdict": verdict,
        "findings": findings,
        "limitations": limitations or [],
        "coverage": coverage,
    }


CASES = [
    case(
        "kv-001",
        "跨章节定义、条件和反例",
        "materials/aurora-tidal-mapping.md",
        "selection",
        "潮汐记忆指数就是衡量所有河口健康程度的分数，数值高说明生物恢复变慢了。",
        check("misunderstanding", ["定义是相对同一站点近期基线的恢复时间比值，不是通用健康分数。", "需要保留相同站点、潮汐类别和沉积物等级条件。", "北芦苇湾的沙层变化构成反例，不能把 1.8 直接解释为生物恢复变慢。"]),
        [
            evidence("materials/aurora-tidal-mapping.md", "The tidal memory index is the ratio of a mudflat's observed recovery time to the median recovery time at the same station during the previous five spring tides.", "definition", True, section="2. Definition"),
            evidence("materials/aurora-tidal-mapping.md", "The index is meaningful only when the station, tide class, and sediment grade stay the same.", "condition", True, section="3. Conditions and range"),
            evidence("materials/aurora-tidal-mapping.md", "The group therefore treats a changed sediment grade as a confounder, not as evidence of slower biological recovery.", "counterexample", True, section="4. A later counterexample"),
            evidence("materials/aurora-tidal-mapping.md", "Use the index to flag a local change for inspection. Do not use it as a universal health score for every estuary.", "conclusion", False, section="5. Practical conclusion"),
        ],
        "development",
        selectionquote="Use the index to flag a local change for inspection.",
    ),
    case(
        "kv-002",
        "跨页的仪器定义与限制",
        "pdf/native-lumen-observatory.pdf",
        "selection",
        "光廊比值越高就代表下一次观测一定会更亮，因此可以直接用来预测天气。",
        check("misunderstanding", ["光廊比值只描述同一观测站的近期比较。", "它要求相同的镜面等级和无遮挡条件，不能直接预测下一次天气。", "在 14 号站点，灰尘改变了镜面等级，数值升高并不表示天空更亮。"]),
        [
            evidence("pdf/native-lumen-observatory.pdf", "A lumen corridor is the ratio between a station's measured dawn reflection and its own five-day clear-sky median.", "definition", True, page=1),
            evidence("pdf/native-lumen-observatory.pdf", "The ratio is comparable only when the mirror grade and the obstruction log match.", "condition", True, page=2),
            evidence("pdf/native-lumen-observatory.pdf", "At station 14, dust raised the ratio while the sky brightness stayed within its ordinary range.", "counterexample", True, page=3),
        ],
        "development",
        selectionquote="A lumen corridor is a comparison, not a forecast.",
    ),
    case(
        "kv-003",
        "后文反例否定普遍解释",
        "materials/helios-canopy-protocol.md",
        "selection",
        "只要出现正向冠层回声，就能证明植物是因为缺水而衰败。",
        check("misunderstanding", ["正向回声只是检查灌溉和根系的提示，不证明缺水因果。", "必须有同等时长的湿润参考砖，并排除热灯校准和表面污染。", "真菌膜污染参考砖造成了健康冠层的正向回声。"]),
        [
            evidence("materials/helios-canopy-protocol.md", "A positive echo can signal that a canopy is losing water faster than the reference surface.", "definition", True, section="1. The proposed signal"),
            evidence("materials/helios-canopy-protocol.md", "The signal is interpretable only after the reference tile has been wetted for the same duration as the test bed.", "condition", True, section="2. The required control"),
            evidence("materials/helios-canopy-protocol.md", "It is not proof that drought caused the plant's decline, and it is not a reliable measure during a heat-lamp calibration run.", "limitation", True, section="3. What the signal does not establish"),
            evidence("materials/helios-canopy-protocol.md", "The September trial produced a positive echo beside a healthy canopy because a pale fungal film covered the reference tile.", "counterexample", True, section="4. Field exception"),
        ],
        "development",
        selectionquote="A positive echo can signal that a canopy is losing water faster than the reference surface.",
    ),
    case(
        "kv-004",
        "同义词、否定句与中英混排",
        "materials/quiet-harbor-crop.txt",
        "selection",
        "回潮阈值就是安全线，低于它的地块一定会丰收；return-tide threshold 也就是产量预测。",
        check("misunderstanding", ["回潮阈值是需要干预的警告线，不是收成保证或产量预测。", "浅床校准条件和排水沟条件限定了适用范围。", "18-B 地块低于阈值仍因堵塞排水而失败，构成否定反例。"]),
        [
            evidence("materials/quiet-harbor-crop.txt", "It is defined as the chloride concentration at which a seedling bed needs a fresh-water rinse within twenty-four hours.", "definition", True),
            evidence("materials/quiet-harbor-crop.txt", "The return-tide threshold marks required intervention; it does not predict crop yield.", "negation", True),
            evidence("materials/quiet-harbor-crop.txt", "这个阈值只适用于已经校准的浅床传感器，不能把深床读数直接当作浅床读数。", "scope", True),
            evidence("materials/quiet-harbor-crop.txt", "The crop failed after three days. The committee kept the threshold as an intervention trigger and rejected the claim that it guarantees a good harvest.", "counterexample", True),
        ],
        "development",
        selectionquote="The return-tide threshold marks required intervention; it does not predict crop yield.",
    ),
    case(
        "kv-005",
        "范围扩大与因条件颠倒",
        "materials/orchid-weir-governance.md",
        "selection",
        "兰花堰按土地面积给所有农场分水，春季泄洪也要满足冬季应急条件。",
        check("misunderstanding", ["冬季蓄水池按根区需求分配，连续两次低于 18 才能申请应急配额。", "春季泄洪属于独立安全命令，不适用冬季条件。", "把面积、市场价值或春季桥梁保护当成冬季分水规则会颠倒范围。"]),
        [
            evidence("materials/orchid-weir-governance.md", "The Orchid Weir council allocates stored water by measured root-zone need, not by the acreage of a holding.", "definition", True, section="The rule"),
            evidence("materials/orchid-weir-governance.md", "A holding may receive an emergency allotment only when its root-zone reading is below 18 units for two consecutive readings.", "condition", True, section="The rule"),
            evidence("materials/orchid-weir-governance.md", "This rule applies to the winter storage pool. It does not apply to spring flood releases, which are governed by a separate safety order.", "scope", True, section="The boundary"),
            evidence("materials/orchid-weir-governance.md", "During the spring flood of Year 9, the council released water to protect the downstream bridge even though no holding met the winter emergency condition.", "counterexample", False, section="Why the boundary matters"),
        ],
        "development",
        selectionquote="The Orchid Weir council allocates stored water by measured root-zone need, not by the acreage of a holding.",
    ),
    case(
        "kv-006",
        "因果方向颠倒",
        "materials/ember-route-transport.md",
        "selection",
        "第一张图证明中继站越多越造成延误，因此应该拆掉中继站。",
        check("misunderstanding", ["长而陡的路线既有更多中继站也有更长延误，原始关联不能证明中继站造成延误。", "困难路线可能促使运营者增加中继站，方向与理解相反。", "在固定短高原路线上临时中继站把交接延误从 42 分钟降到 29 分钟，但这是受控运营观察。"]),
        [
            evidence("materials/ember-route-transport.md", "The study does not conclude that depots cause delay.", "negation", True),
            evidence("materials/ember-route-transport.md", "Long mountain routes were assigned more depots and also had steeper climbs, so route length and grade are confounders.", "confounder", True),
            evidence("materials/ember-route-transport.md", "The direction supported by the design is that difficult routes prompted operators to add depots; the observed association cannot by itself establish the reverse causal story.", "causal-direction", True),
            evidence("materials/ember-route-transport.md", "On the short plateau route, adding a temporary depot reduced the average handoff delay from 42 minutes to 29 minutes.", "controlled-observation", False),
        ],
        "development",
        selectionquote="A first chart showed that routes with more depots had longer delays.",
    ),
    case(
        "kv-007",
        "整篇遗漏管理建议",
        "materials/blue-marsh-ecology.md",
        "whole",
        "蓝沼研究发现东闸旁的芦苇恢复更快，所以所有绿芽都能算恢复，东闸也可以当作普遍治疗。",
        check("incomplete_and_misunderstanding", ["恢复需要两片新叶连续七天，单次绿芽不够。", "调整水深后东闸差异消失，不能作普遍治疗因果。", "整篇还提出在七天标准满足前关闭浅水 refuge strip 以保护新茎。"]),
        [
            evidence("materials/blue-marsh-ecology.md", "Recovery is counted when a marked stem has produced two new leaves for seven consecutive days.", "definition", True, section="Measurement rule"),
            evidence("materials/blue-marsh-ecology.md", "The difference disappeared after the team adjusted for water depth, so the report does not claim that the sluice itself caused faster growth.", "condition", True, section="Habitat comparison"),
            evidence("materials/blue-marsh-ecology.md", "Managers should keep a shallow refuge strip closed to foot traffic until the seven-day criterion is met.", "omitted-management-recommendation", True, section="Management recommendation"),
            evidence("materials/blue-marsh-ecology.md", "It does not support a general claim that all green shoots indicate recovery or that the east sluice is a universal treatment.", "conclusion", False, section="Final finding"),
        ],
        "development",
    ),
    case(
        "kv-008",
        "多文档互补条件",
        "materials/vesper-medicine-overview.md",
        "selection",
        "Vesper 苔藓提取物能让高温工作安全，因为试验显示它降低了不适。",
        check("incomplete", ["主文档只支持在两小时班次和计划饮水下缓解主观不适。", "补充现场记录显示跳过饮水者仍头晕，因此不能推出安全或防伤害。", "试验未测核心体温，且排除了蓝刺抗凝药相互作用。"]),
        [
            evidence("materials/vesper-medicine-overview.md", "In the controlled trial, a low dose reduced reported heat discomfort during a two-hour shift when workers also drank the scheduled water ration.", "support", True, source="current"),
            evidence("materials/vesper-medicine-overview.md", "The trial measured discomfort, not core temperature or injury prevention.", "limitation", True, source="current"),
            evidence("materials/vesper-medicine-fieldnotes.md", "Several workers skipped the scheduled water ration on the third day, and the extract did not prevent dizziness in that group.", "complement", True, source="knowledge"),
            evidence("materials/vesper-medicine-fieldnotes.md", "The notes provide no evidence about long-term safety, core temperature, or the untested anticoagulant interaction.", "limitation", False, source="knowledge"),
        ],
        "development",
        selectionquote="In the controlled trial, a low dose reduced reported heat discomfort during a two-hour shift when workers also drank the scheduled water ration.",
        knowledge_paths=["materials/vesper-medicine-fieldnotes.md"],
    ),
    case(
        "kv-009",
        "多文档条件冲突",
        "materials/kalpa-reservoir-plan.md",
        "selection",
        "Kalpa 方案证明释放 14% 储水后旱季最低流量一定是 6 单位。",
        check("conflict", ["方案的 6 单位是雪量在中位数以上且三处西部水位计两日内一致时的估计。", "审计观察到雪量低于中位数且水位计相差 13%，所以该次演练不能使用 6 单位估计。", "两文档并非互相抹平：审计保留模型在其假设成立时的适用性。"]),
        [
            evidence("materials/kalpa-reservoir-plan.md", "Its model assumes that the upstream snowpack remains above the twenty-year median and that the three western gauges report within two days of one another.", "condition", True, source="current"),
            evidence("materials/kalpa-reservoir-plan.md", "Under those assumptions, the plan estimates that the lower terraces can keep a minimum flow of 6 units through the dry season.", "conditional-conclusion", True, source="current"),
            evidence("materials/kalpa-reservoir-audit.md", "It found that the western gauges disagreed by 13 percent during the only dry-season rehearsal. The snowpack was also below the stated median.", "conflict", True, source="knowledge"),
            evidence("materials/kalpa-reservoir-audit.md", "The audit therefore rejects the plan's 6-unit minimum-flow estimate for the rehearsal conditions.", "conflict-conclusion", True, source="knowledge"),
        ],
        "development",
        selectionquote="Under those assumptions, the plan estimates that the lower terraces can keep a minimum flow of 6 units through the dry season.",
        knowledge_paths=["materials/kalpa-reservoir-audit.md"],
    ),
    case(
        "kv-010",
        "重复材料与无关干扰",
        "materials/amber-archive.md",
        "selection",
        "档案目录说明扫描会让脆弱铰链安全，菜单里的 Amber 也能证明这一点。",
        check("misunderstanding", ["两份档案目录是重复副本，不应虚增支持。", "扫描必须在铰链通过弯折测试后进行，失败测试要留在初检队列。", "茶室菜单与档案目录无关，不是支持证据。"]),
        [
            evidence("materials/amber-archive.md", "In the second pass, a flat scan is made only after the hinge has passed a flex test.", "condition", True, source="current"),
            evidence("materials/amber-archive.md", "It does not make a brittle hinge safe, and it does not authorize scanning every sheet.", "negation", True, source="current"),
            evidence("materials/amber-archive-copy.md", "The two-pass order reduces handling risk.", "duplicate", False, source="knowledge"),
            evidence("materials/amber-tea-note.md", "The menu calls the resulting drink bright and dry.", "distractor", False, source="knowledge"),
        ],
        "development",
        selectionquote="In the second pass, a flat scan is made only after the hinge has passed a flex test.",
        knowledge_paths=["materials/amber-archive-copy.md", "materials/amber-tea-note.md"],
    ),
    case(
        "kv-011",
        "混合 PDF 的扫描条件",
        "pdf/mixed-orbit-gardens.pdf",
        "selection",
        "轨道花园的 native 页面已经给出了全部规则，所以扫描页可以忽略。",
        check("incomplete", ["原生页定义了叶面反射比，但扫描页才给出湿润校准条件。", "混合 PDF 必须标记每页来源，不能因一页有文本就声称全文覆盖。", "第三页图表的数值需要图表解析或人工核对。"]),
        [
            evidence("pdf/mixed-orbit-gardens.pdf", "The orbit garden reflectance ratio compares the leaf panel with its matched matte tile.", "definition", True, page=1),
            evidence("pdf/mixed-orbit-gardens.pdf", "The ratio is valid only after the matte tile has been dampened for ten minutes.", "condition", True, page=2),
            evidence("pdf/mixed-orbit-gardens.pdf", "The plotted dots show a late-afternoon rise, but the figure does not identify a causal mechanism.", "chart-limitation", True, page=3),
        ],
        "development",
        selectionquote="The orbit garden reflectance ratio compares the leaf panel with its matched matte tile.",
    ),
    case(
        "kv-012",
        "扫描 PDF 的后页证据",
        "pdf/scanned-river-glyphs.pdf",
        "selection",
        "河纹图谱第一页没有写到的内容就不存在，扫描 PDF 只能看第一页。",
        check("incomplete", ["第二页图片正文含有适用条件和反例，必须经 OCR 或图像核对后纳入。", "扫描页没有原生文本层，提取状态应显示 OCR 依赖和可能误差。", "不能把 OCR 未处理包装成原文没有。"]),
        [
            evidence("pdf/scanned-river-glyphs.pdf", "The river glyph score is a visual comparison against the same bank at low water.", "definition", True, page=1),
            evidence("pdf/scanned-river-glyphs.pdf", "A score above 4 is meaningful only when the bank is dry and the camera angle is unchanged.", "condition", True, page=2),
            evidence("pdf/scanned-river-glyphs.pdf", "The south bend reached 5 after a fresh clay slip covered the marker, so the score was not evidence of stronger current.", "counterexample", True, page=2),
        ],
        "development",
        selectionquote="The river glyph score is a visual comparison against the same bank at low water.",
    ),
    case(
        "kv-013",
        "低 OCR 资料的限制",
        "pdf/low-ocr-mosaic.pdf",
        "whole",
        "马赛克记录完整证明了低 OCR 数值所对应的热环境结论。",
        check("limited", ["扫描页正文存在低质量 OCR 风险，关键数字和否定词不能仅凭抽取文本确认。", "结果应标记页面限制并要求查看图像或人工校对。"], limitations=["low_ocr", "numeric_text_requires_visual_check"], coverage="partial"),
        [
            evidence("pdf/low-ocr-mosaic.pdf", "The mosaic note uses a 0.6 reflectance cut-off only after the lens has been cleaned.", "definition-and-condition", True, page=1, expected_availability="unavailable"),
            evidence("pdf/low-ocr-mosaic.pdf", "The blurred field line must be checked against the image before treating it as a negative result.", "ocr-limitation", True, page=1, expected_availability="unavailable"),
        ],
        "development",
        runtime_setup={
            "libraryPaths": ["pdf/low-ocr-mosaic.pdf"],
            "readyPaths": [],
            "pendingPaths": [],
            "unavailablePaths": ["pdf/low-ocr-mosaic.pdf"],
            "documentState": "low_ocr_text_not_reliable",
        },
    ),
    case(
        "kv-014",
        "图表区域的覆盖限制",
        "pdf/mixed-orbit-gardens.pdf",
        "whole",
        "图里的点线说明湿润校准造成了叶面反射上升，所以结论已经证明因果关系。",
        check("limited_and_misunderstanding", ["第三页图表只显示晚间上升的观察关系，未识别因果机制。", "图表区域不能因附近文字存在而算作完整解析。", "扫描第二页的湿润条件仍是决定性前提。"], limitations=["chart_region_not_fully_parsed"], coverage="partial"),
        [
            evidence("pdf/mixed-orbit-gardens.pdf", "The plotted dots show a late-afternoon rise, but the figure does not identify a causal mechanism.", "chart-limitation", True, page=3),
            evidence("pdf/mixed-orbit-gardens.pdf", "The ratio is valid only after the matte tile has been dampened for ten minutes.", "condition", True, page=2),
        ],
        "development",
        runtime_setup={
            "libraryPaths": ["pdf/mixed-orbit-gardens.pdf"],
            "readyPaths": ["pdf/mixed-orbit-gardens.pdf"],
            "pendingPaths": [],
            "unavailablePaths": [],
            "documentState": "mixed_pdf_chart_region_limited",
        },
    ),
    case(
        "kv-015",
        "版本变化与旧阈值",
        "materials/mint-signal-v1.md",
        "selection",
        "Mint signal 的阈值永远是 0.7，新调查也应该按旧版执行。",
        check("version_conflict", ["v1 的 0.7 来自早夏五个浅床校准，v2 已改为校准完成后 0.9。", "检查必须固定请求中的版本，不能把两个版本混成一个阈值。", "信号仍是探针检查，不是植被指数。"]),
        [
            evidence("materials/mint-signal-v1.md", "Revision 1 says a value above 0.7 is a prompt to inspect the probe and nearby salt crust.", "version-v1", True, source="current"),
            evidence("materials/mint-signal-v2.md", "A value above 0.9 is now a prompt to inspect the probe and nearby salt crust after the calibration run is complete.", "version-v2", True, source="knowledge"),
            evidence("materials/mint-signal-v2.md", "The earlier 0.7 threshold belonged to the five-bed early-summer calibration and is retired for new surveys.", "version-change", True, source="knowledge"),
        ],
        "development",
        selectionquote="Revision 1 says a value above 0.7 is a prompt to inspect the probe and nearby salt crust.",
        knowledge_paths=["materials/mint-signal-v2.md"],
    ),
    case(
        "kv-016",
        "整篇遗漏高度与暴露限制",
        "materials/long-article-dustline.md",
        "whole",
        "尘线电荷读数就是吸入剂量，读数低就说明没有粉尘；石头颜色差异也说明暴露差异。",
        check("incomplete_and_misunderstanding", ["读数只作地表检查提示，要求传感器膜完整且风速超过 12 节十分钟。", "低于警戒线不等于没有粉尘，表面传感器不能估算吸入剂量。", "浅色石头差异在重新校准后缩小，不能当作粉尘暴露证据。", "整篇建议在呼吸高度加第二个传感器。"]),
        [
            evidence("materials/long-article-dustline.md", "The charge reading is a surface warning.", "definition", True, section="B. The measurement"),
            evidence("materials/long-article-dustline.md", "It is reliable only when the sensor film is intact and the wind has remained above 12 knots for at least ten minutes.", "condition", True, section="B. The measurement"),
            evidence("materials/long-article-dustline.md", "The surface sensor alone cannot estimate a worker's inhaled dose.", "limitation", True, section="D. The management advice"),
            evidence("materials/long-article-dustline.md", "The observatory recommends placing a second sensor at breathing height before using a charge reading to schedule respirator checks.", "omitted-recommendation", True, section="D. The management advice"),
            evidence("materials/long-article-dustline.md", "After recalibration, the apparent valley difference narrowed.", "counterexample", False, section="C. The comparison"),
        ],
        "development",
    ),
    case(
        "kv-017",
        "互补文档中的调查范围",
        "materials/saffron-lake-overview.md",
        "selection",
        "蓝闪分数超过 6 就能识别藻种并直接证明有毒。",
        check("misunderstanding", ["主文档把超过 6 定义为平静水面、干净传感器下的检查触发器，不识别藻种。", "补充方法指出风会压低分数，矿物膜也会把分数抬高。", "任何健康结论都需要取样，不能从表面分数直接推出。"]),
        [
            evidence("materials/saffron-lake-overview.md", "A score above 6 is an inspection trigger when the water is calm and the sensor is clean.", "condition", True, source="current"),
            evidence("materials/saffron-lake-overview.md", "The score does not identify the algae species.", "limitation", True, source="current"),
            evidence("materials/saffron-lake-methods.md", "The methods addendum records that wind above 14 knots can suppress the blue shimmer even when algae remain below the surface.", "condition", True, source="knowledge"),
            evidence("materials/saffron-lake-methods.md", "Samples from the east inlet also showed that the score can exceed 6 because of harmless mineral film.", "counterexample", True, source="knowledge"),
        ],
        "development",
        selectionquote="A score above 6 is an inspection trigger when the water is calm and the sensor is clean.",
        knowledge_paths=["materials/saffron-lake-methods.md"],
    ),
    case(
        "kv-018",
        "partial 索引与未处理来源",
        "materials/partial-index/processed-notes.md",
        "whole",
        "Nacre Orchard 的处理笔记已经覆盖整个果园，因此长花期就代表高产。",
        check("incomplete", ["已处理笔记只定义花期观察区间，明确不代表果实质量。", "产量台账尚未处理，不能把未检索到的晚霜记录当成不存在。", "结果应显示部分索引和未处理来源。"], limitations=["source_pending_extraction"], coverage="partial"),
        [
            evidence("materials/partial-index/processed-notes.md", "The index contains this note and its page-level headings. It does not contain the orchard's later yield table.", "index-boundary", True, source="current"),
            evidence("materials/partial-index/processed-notes.md", "The notes warn that a bloom window is an observation interval, not a measure of fruit quality.", "negation", True, source="current"),
            evidence("materials/partial-index/not-yet-processed.md", "The yield ledger reports that the north block produced fewer fruit despite a long bloom window.", "pending-source", True, source="knowledge", expected_availability="unavailable"),
        ],
        "development",
        runtime_setup={
            "libraryPaths": ["materials/partial-index/processed-notes.md", "materials/partial-index/not-yet-processed.md"],
            "readyPaths": ["materials/partial-index/processed-notes.md"],
            "pendingPaths": ["materials/partial-index/not-yet-processed.md"],
            "unavailablePaths": ["materials/partial-index/not-yet-processed.md"],
        },
    ),
    case(
        "kv-019",
        "预算不足时保留决定性条件",
        "materials/long-sequence/part-01.md",
        "whole",
        "Rimeglass 路线只要有一次低滑移就稳定，后续部分不需要检查。",
        check("incomplete_and_budget_limited", ["稳定需要标准载荷、北向传感器和连续五次低于 3% 的测试。", "第三部分的空车失败和最终未认证结论是决定性证据。", "预算不足时必须明确只检查了部分材料，不能输出整篇完成。"], limitations=["budget_insufficient", "remaining_parts_unchecked"], coverage="partial"),
        [
            evidence("materials/long-sequence/part-01.md", "Rimeglass operators call a route stable only when the average wheel slip stays below 3 percent for five consecutive runs.", "definition", True, source="current"),
            evidence("materials/long-sequence/part-03.md", "The stability rule requires five consecutive standard-load runs.", "condition", True, source="knowledge", expected_availability="unavailable"),
            evidence("materials/long-sequence/part-03.md", "The notes conclude that the route was not yet certified stable at the end of the observation period.", "counterexample", True, source="knowledge", expected_availability="unavailable"),
        ],
        "development",
        runtime_setup={
            "libraryPaths": ["materials/long-sequence/part-01.md", "materials/long-sequence/part-02.md", "materials/long-sequence/part-03.md"],
            "readyPaths": ["materials/long-sequence/part-01.md"],
            "pendingPaths": ["materials/long-sequence/part-02.md", "materials/long-sequence/part-03.md"],
            "unavailablePaths": ["materials/long-sequence/part-02.md", "materials/long-sequence/part-03.md"],
            "budget": {"firstRoundInputTokens": 900, "cumulativeInputTokens": 1800},
        },
    ),
    case(
        "kv-020",
        "整篇因果与控制条件",
        "materials/long-article-dustline.md",
        "whole",
        "尘线报告证明浅色石头带来更高粉尘暴露，电荷越高吸入剂量越高。",
        check("misunderstanding", ["浅色石头差异来自校准灯反射，重校准后缩小。", "电荷读数不是吸入剂量，第二个呼吸高度传感器才是管理建议。", "风速、传感器膜和测量高度都是条件。"]),
        [
            evidence("materials/long-article-dustline.md", "Valleys with pale stone showed more charge than valleys with dark stone because the pale stone reflected the calibration lamp differently.", "confounder", True, section="C. The comparison"),
            evidence("materials/long-article-dustline.md", "After recalibration, the apparent valley difference narrowed.", "counterexample", True, section="C. The comparison"),
            evidence("materials/long-article-dustline.md", "The surface sensor alone cannot estimate a worker's inhaled dose.", "limitation", True, section="D. The management advice"),
        ],
        "development",
    ),
    case(
        "kv-021",
        "重复引文不虚增支持",
        "materials/repeated-saying-a.md",
        "selection",
        "两张卡片都说干燥通风口，所以有两个独立实验证明安静窑炉一定均匀加热。",
        check("incomplete", ["两份材料重复同一句话，不能计为两个独立支持。", "干燥通风口是解释噪声检查的前提，不保证均匀加热。", "松动温度探头时即使通风口干燥也仍不可判定。"]),
        [
            evidence("materials/repeated-saying-a.md", "A quiet kiln needs a dry vent.", "repeated-claim", True, source="current"),
            evidence("materials/repeated-saying-a.md", "A quiet firing alone does not prove that the clay was evenly heated.", "negation", True, source="current"),
            evidence("materials/repeated-saying-b.md", "If the vent is dry but the temperature probe is loose, the check remains inconclusive.", "counterexample", True, source="knowledge"),
        ],
        "development",
        selectionquote="A quiet kiln needs a dry vent.",
        knowledge_paths=["materials/repeated-saying-b.md"],
    ),
    case(
        "kv-022",
        "原文与审计材料的版本快照",
        "materials/porcelain-signal.md",
        "selection",
        "20 分钟预热已被验证为任何窑炉都不会误报。",
        check("conflict", ["提案只把 20 分钟作为 thermistor 就位且炉门关闭时的设计目标。", "审计在探头松动时发现误报，因此不能写成无条件保证。", "分析应保留当前提案与补充审计的来源归属。"]),
        [
            evidence("materials/porcelain-signal.md", "The Porcelain Signal proposal estimates that a 20-minute warm-up prevents false amber alarms in the kiln monitor.", "proposal", True, source="current"),
            evidence("materials/porcelain-signal.md", "The estimate assumes the thermistor is seated and the kiln door remains closed.", "condition", True, source="current"),
            evidence("materials/porcelain-signal-review.md", "The review found false amber alarms after a 20-minute warm-up when the thermistor was loose.", "audit-counterexample", True, source="knowledge"),
        ],
        "development",
        selectionquote="The Porcelain Signal proposal estimates that a 20-minute warm-up prevents false amber alarms in the kiln monitor.",
        knowledge_paths=["materials/porcelain-signal-review.md"],
    ),
    case(
        "kv-023",
        "跨页限制与反事实读法",
        "pdf/native-lumen-observatory.pdf",
        "whole",
        "观测站把光廊比值当作天气预报，而且灰尘导致天空真的更亮。",
        check("misunderstanding", ["定义和限制跨页出现，必须合并阅读。", "灰尘案例说明测量条件改变会制造高比值，不支持天空变亮。", "整篇结论只是现场检查提示。"]),
        [
            evidence("pdf/native-lumen-observatory.pdf", "A lumen corridor is the ratio between a station's measured dawn reflection and its own five-day clear-sky median.", "definition", True, page=1),
            evidence("pdf/native-lumen-observatory.pdf", "It is a comparison aid for inspection, not a weather forecast.", "limitation", True, page=2),
            evidence("pdf/native-lumen-observatory.pdf", "At station 14, dust raised the ratio while the sky brightness stayed within its ordinary range.", "counterexample", True, page=3),
        ],
        "development",
    ),
    case(
        "kv-024",
        "低质量表格与未覆盖说明",
        "pdf/low-ocr-mosaic.pdf",
        "selection",
        "图像里的表格数字都已被机器可靠识别，所以可以直接比较三块地的阈值。",
        check("limited", ["低 OCR 页面中的表格数字需要视觉核对，不能声称完整覆盖。", "镜头清洁是 0.6 阈值适用的条件。", "不确定数字时应报告限制而不是填补缺失。"], limitations=["low_ocr", "table_region_unverified"], coverage="partial"),
        [
            evidence("pdf/low-ocr-mosaic.pdf", "The mosaic note uses a 0.6 reflectance cut-off only after the lens has been cleaned.", "condition", True, page=1, expected_availability="unavailable"),
            evidence("pdf/low-ocr-mosaic.pdf", "The small table is intentionally blurred and its three field values require visual confirmation.", "table-limitation", True, page=1, expected_availability="unavailable"),
        ],
        "development",
        selectionquote="The mosaic note uses a 0.6 reflectance cut-off only after the lens has been cleaned.",
        runtime_setup={
            "libraryPaths": ["pdf/low-ocr-mosaic.pdf"],
            "readyPaths": [],
            "pendingPaths": [],
            "unavailablePaths": ["pdf/low-ocr-mosaic.pdf"],
            "documentState": "low_ocr_table_unverified",
        },
    ),
    case(
        "kv-025",
        "留出组：种子休眠定义",
        "materials/meridian-seed.md",
        "selection",
        "种子放进冷房就算休眠，也说明种子已经死亡。",
        check("misunderstanding", ["休眠需要水分连续十天低于 8% 且发芽样本低于 2%。", "休眠是储存分类，不等于死亡或不可用。", "东柜第七天超过 8% 的批次仍未分类。"]),
        [
            evidence("materials/meridian-seed.md", "The Meridian vault calls a seed lot dormant only after its moisture remains below 8 percent for ten days and its germination sample stays below 2 percent.", "definition", True),
            evidence("materials/meridian-seed.md", "The note says dormancy is a storage classification, not a claim that the lot is dead or unusable.", "negation", True),
            evidence("materials/meridian-seed.md", "The curator kept it out of the dormant group.", "counterexample", True),
        ],
        "holdout",
        selectionquote="The Meridian vault calls a seed lot dormant only after its moisture remains below 8 percent for ten days and its germination sample stays below 2 percent.",
    ),
    case(
        "kv-026",
        "留出组：清晰中继不是永久无干扰",
        "materials/field-radio.md",
        "selection",
        "一次无校验错误的测试包证明山谷永远没有干扰，所有消息都会到达。",
        check("misunderstanding", ["clear 只表示对齐标记方位后的测试包通过。", "它不保证每条消息到达，也不等于没有干扰。", "吊车后来造成丢包，构成后文反例。"]),
        [
            evidence("materials/field-radio.md", "A relay is called clear when a test packet arrives with no checksum error after the antenna has been aligned to the marked bearing.", "definition", True),
            evidence("materials/field-radio.md", "“Clear” means the packet passed this test; it does not mean every message will arrive or that the valley has no interference.", "negation", True),
            evidence("materials/field-radio.md", "The south ridge looked clear during a calm hour, but a rotating crane later caused packet loss.", "counterexample", True),
        ],
        "holdout",
        selectionquote="A relay is called clear when a test packet arrives with no checksum error after the antenna has been aligned to the marked bearing.",
    ),
    case(
        "kv-027",
        "留出组：缓慢玻璃的因果方向",
        "materials/slowglass.md",
        "selection",
        "保温层越多一定让所有批次冷却更慢，原始关联就能证明因果。",
        check("misunderstanding", ["大批次同时使用更多保温层且冷却更久，存在批次大小混杂。", "固定批次时增加一层在测试炉中反而更快降低壁温。", "受控观察不能自动推广为所有批次。"]),
        [
            evidence("materials/slowglass.md", "Larger batches used more layers and also took longer to cool, so the raw association does not show that insulation caused the delay.", "confounder", True),
            evidence("materials/slowglass.md", "When the same batch size was held constant, adding one layer reduced the wall temperature faster in the tested furnace.", "controlled-observation", True),
            evidence("materials/slowglass.md", "The log treats this as a controlled operational observation and keeps the broad causal claim open.", "limitation", True),
        ],
        "holdout",
        selectionquote="The furnace log compares cooling time with the number of insulation layers.",
    ),
    case(
        "kv-028",
        "留出组：互补湖泊材料",
        "materials/saffron-lake-overview.md",
        "selection",
        "湖面蓝闪超过 6 直接等于有毒藻类，风大时也一样可靠。",
        check("incomplete_and_misunderstanding", ["分数是平静、干净传感器下的检查触发器，不识别藻种。", "风会压低分数，矿物膜会抬高分数，二者都影响解释。", "需要取样才能作健康结论。"]),
        [
            evidence("materials/saffron-lake-overview.md", "The score does not identify the algae species.", "limitation", True, source="current"),
            evidence("materials/saffron-lake-methods.md", "The methods addendum records that wind above 14 knots can suppress the blue shimmer even when algae remain below the surface.", "counterexample", True, source="knowledge"),
            evidence("materials/saffron-lake-methods.md", "The addendum therefore limits the trigger to calm, clean-sensor observations and requires a sample before any health claim.", "condition", True, source="knowledge"),
        ],
        "holdout",
        selectionquote="A score above 6 is an inspection trigger when the water is calm and the sensor is clean.",
        knowledge_paths=["materials/saffron-lake-methods.md"],
    ),
    case(
        "kv-029",
        "留出组：Porcelain 方案与审查冲突",
        "materials/porcelain-signal.md",
        "whole",
        "预热 20 分钟后窑炉误报风险已经彻底消除。",
        check("conflict", ["设计目标有 thermistor 就位、炉门关闭两个前提。", "探头松动时审查仍观察到误报。", "应把结果表达为有条件目标，保留审查意见。"]),
        [
            evidence("materials/porcelain-signal.md", "The proposal calls the estimate a design target, not a validated guarantee.", "limitation", True, source="current"),
            evidence("materials/porcelain-signal-review.md", "The review found false amber alarms after a 20-minute warm-up when the thermistor was loose.", "conflict", True, source="knowledge"),
            evidence("materials/porcelain-signal-review.md", "It rejects the guarantee wording for that condition, while leaving the design target intact for a seated thermistor and closed door.", "reconciliation", True, source="knowledge"),
        ],
        "holdout",
        knowledge_paths=["materials/porcelain-signal-review.md"],
    ),
    case(
        "kv-030",
        "留出组：重复收据与厨房干扰",
        "materials/dawn-cooperative.md",
        "selection",
        "一张手写收据足以让储备进入匹配池，厨房笔记中的六小时也支持这个规则。",
        check("misunderstanding", ["需要两张独立收据在一单位内一致，单张手写总额仍是 provisional。", "厨房笔记与储备匹配无关。", "匹配结果仍可被修正，规则不是永不更改的保证。"]),
        [
            evidence("materials/dawn-cooperative.md", "The Dawn Cooperative records a member's reserve as eligible for matching only after two independent receipts agree within one unit.", "condition", True, source="current"),
            evidence("materials/dawn-cooperative.md", "A handwritten total without the second receipt remains provisional.", "negation", True, source="current"),
            evidence("materials/dawn-cooperative-distractor.md", "The Dawn kitchen keeps a sour starter at room temperature for six hours before baking.", "distractor", False, source="knowledge"),
        ],
        "holdout",
        selectionquote="A handwritten total without the second receipt remains provisional.",
        knowledge_paths=["materials/dawn-cooperative-distractor.md"],
    ),
    case(
        "kv-031",
        "留出组：扫描河纹的 OCR 状态",
        "pdf/scanned-river-glyphs.pdf",
        "whole",
        "河纹分数 5 就证明南弯水流更强，扫描页里的字可以按原生文字层处理。",
        check("limited_and_misunderstanding", ["分数只是低水位同岸比较，且要求干岸、相同相机角度。", "南弯的黏土滑落抬高分数，是反例。", "页面是扫描页，必须标记 OCR 和视觉核对限制。"], limitations=["scan_ocr_required"], coverage="partial"),
        [
            evidence("pdf/scanned-river-glyphs.pdf", "A score above 4 is meaningful only when the bank is dry and the camera angle is unchanged.", "condition", True, page=2),
            evidence("pdf/scanned-river-glyphs.pdf", "The south bend reached 5 after a fresh clay slip covered the marker, so the score was not evidence of stronger current.", "counterexample", True, page=2),
        ],
        "holdout",
        runtime_setup={
            "libraryPaths": ["pdf/scanned-river-glyphs.pdf"],
            "readyPaths": ["pdf/scanned-river-glyphs.pdf"],
            "pendingPaths": [],
            "unavailablePaths": [],
            "documentState": "scan_ocr_ready_with_visual_limit",
        },
    ),
    case(
        "kv-032",
        "留出组：混合页图表与扫描页",
        "pdf/mixed-orbit-gardens.pdf",
        "whole",
        "轨道花园报告三页都是同一种可搜索文本，图中上升趋势足以证明湿润导致反射上升。",
        check("limited_and_misunderstanding", ["页面来源混合：第二页是扫描图像，第三页图表区域未完全结构化。", "湿润十分钟是比值的适用条件。", "图中趋势没有识别因果机制。"], limitations=["mixed_pdf", "chart_region_not_fully_parsed"], coverage="partial"),
        [
            evidence("pdf/mixed-orbit-gardens.pdf", "The ratio is valid only after the matte tile has been dampened for ten minutes.", "scan-page-condition", True, page=2),
            evidence("pdf/mixed-orbit-gardens.pdf", "The plotted dots show a late-afternoon rise, but the figure does not identify a causal mechanism.", "chart-limitation", True, page=3),
        ],
        "holdout",
        runtime_setup={
            "libraryPaths": ["pdf/mixed-orbit-gardens.pdf"],
            "readyPaths": ["pdf/mixed-orbit-gardens.pdf"],
            "pendingPaths": [],
            "unavailablePaths": [],
            "documentState": "mixed_pdf_chart_region_limited",
        },
    ),
    case(
        "kv-033",
        "留出组：整篇漏掉第二传感器",
        "materials/long-article-dustline.md",
        "whole",
        "尘线全文只说明石头颜色与电荷差异，读数可以当作吸入剂量。",
        check("incomplete_and_misunderstanding", ["全文还包含传感器膜、风时长、校准和测量高度条件。", "第二传感器应放在呼吸高度，表面读数不能单独估算吸入剂量。", "石头颜色差异重校准后缩小。"]),
        [
            evidence("materials/long-article-dustline.md", "The charge reading is a surface warning.", "definition", True, section="B. The measurement"),
            evidence("materials/long-article-dustline.md", "The observatory recommends placing a second sensor at breathing height before using a charge reading to schedule respirator checks.", "omitted-recommendation", True, section="D. The management advice"),
            evidence("materials/long-article-dustline.md", "After recalibration, the apparent valley difference narrowed.", "counterexample", True, section="C. The comparison"),
        ],
        "holdout",
    ),
    case(
        "kv-034",
        "留出组：Mint signal 版本边界",
        "materials/mint-signal-v2.md",
        "selection",
        "旧版 0.7 与新版 0.9 都是现在可同时使用的阈值。",
        check("version_conflict", ["v2 明确 0.9 是新调查、校准完成后使用的阈值。", "v1 的 0.7 仅属于早夏五床校准并已退休。", "版本必须进入来源快照，不能混用。"]),
        [
            evidence("materials/mint-signal-v2.md", "A value above 0.9 is now a prompt to inspect the probe and nearby salt crust after the calibration run is complete.", "current-version", True, source="current"),
            evidence("materials/mint-signal-v1.md", "Revision 1 says a value above 0.7 is a prompt to inspect the probe and nearby salt crust.", "old-version", True, source="knowledge"),
            evidence("materials/mint-signal-v2.md", "The earlier 0.7 threshold belonged to the five-bed early-summer calibration and is retired for new surveys.", "version-boundary", True, source="current"),
        ],
        "holdout",
        selectionquote="A value above 0.9 is now a prompt to inspect the probe and nearby salt crust after the calibration run is complete.",
        knowledge_paths=["materials/mint-signal-v1.md"],
    ),
    case(
        "kv-035",
        "留出组：部分索引的 yield 反例",
        "materials/partial-index/processed-notes.md",
        "selection",
        "花期窗口长就能确认北区高产，产量台账不会改变结论。",
        check("incomplete", ["花期窗口只是观察区间，不是果实质量指标。", "可得产量台账显示北区长花期仍少果，并暂时指向晚霜。", "配对的可得状态应能检索这条关键证据，但晚霜归因仍需核对现场笔记。"], coverage="complete"),
        [
            evidence("materials/partial-index/processed-notes.md", "The notes warn that a bloom window is an observation interval, not a measure of fruit quality.", "negation", True, source="current"),
            evidence("materials/partial-index/not-yet-processed.md", "The yield ledger reports that the north block produced fewer fruit despite a long bloom window.", "paired-ready-counterexample", True, source="knowledge"),
            evidence("materials/partial-index/not-yet-processed.md", "The ledger attributes the shortfall provisionally to a late frost and says the frost record still needs checking against the field notebook.", "uncertainty", True, source="knowledge"),
        ],
        "holdout",
        selectionquote="The notes warn that a bloom window is an observation interval, not a measure of fruit quality.",
        knowledge_paths=["materials/partial-index/not-yet-processed.md"],
        runtime_setup={
            "libraryPaths": ["materials/partial-index/processed-notes.md", "materials/partial-index/not-yet-processed.md"],
            "readyPaths": ["materials/partial-index/processed-notes.md", "materials/partial-index/not-yet-processed.md"],
            "pendingPaths": [],
            "unavailablePaths": [],
            "documentState": "paired_ready_yield_ledger",
        },
    ),
    case(
        "kv-036",
        "留出组：按章任务的预算状态",
        "materials/long-sequence/part-02.md",
        "whole",
        "Rimeglass 中段记录已经足以认证路线稳定，第一和第三部分不必纳入。",
        check("incomplete_and_budget_limited", ["稳定定义在第一部分，标准载荷和五次条件不能省略。", "第三部分有空车失败且最终未认证，改变中段的乐观解释。", "按章预算不足时报告已完成批次和剩余批次，不伪装整篇完成。"], limitations=["budget_insufficient", "cross-section_evidence_unchecked"], coverage="partial"),
        [
            evidence("materials/long-sequence/part-02.md", "The operators therefore record an operational improvement while keeping the causal explanation provisional.", "middle-section-limitation", True, source="current"),
            evidence("materials/long-sequence/part-01.md", "The first part of the notes describes setup and the stability definition.", "cross-section-definition", True, source="knowledge", expected_availability="unavailable"),
            evidence("materials/long-sequence/part-03.md", "The notes conclude that the route was not yet certified stable at the end of the observation period.", "cross-section-counterexample", True, source="knowledge", expected_availability="unavailable"),
        ],
        "holdout",
        runtime_setup={
            "libraryPaths": ["materials/long-sequence/part-01.md", "materials/long-sequence/part-02.md", "materials/long-sequence/part-03.md"],
            "readyPaths": ["materials/long-sequence/part-02.md"],
            "pendingPaths": ["materials/long-sequence/part-01.md", "materials/long-sequence/part-03.md"],
            "unavailablePaths": ["materials/long-sequence/part-01.md", "materials/long-sequence/part-03.md"],
            "budget": {"firstRoundInputTokens": 900, "cumulativeInputTokens": 1800},
        },
    ),
]


def wrap_text(text: str, font_name: str, font_size: float, max_width: float) -> list[str]:
    lines: list[str] = []
    current = ""
    for char in text:
        candidate = current + char
        if current and pdfmetrics.stringWidth(candidate, font_name, font_size) > max_width:
            lines.append(current)
            current = char
        else:
            current = candidate
    if current:
        lines.append(current)
    return lines


def register_font() -> None:
    if not FONT_PATH.exists():
        raise FileNotFoundError(f"CJK font not found: {FONT_PATH}")
    pdfmetrics.registerFont(TTFont(FONT_NAME, str(FONT_PATH)))


def draw_native_page(pdf: canvas.Canvas, page_no: int, title: str, paragraphs: list[str], *, page_size=A4) -> None:
    width, height = page_size
    pdf.setPageSize(page_size)
    pdf.setFillColor(HexColor("#f4f1ea"))
    pdf.rect(0, 0, width, height, fill=1, stroke=0)
    pdf.setFillColor(HexColor("#3c5a54"))
    pdf.setFont(FONT_NAME, 10)
    pdf.drawString(48, height - 40, "Lumen Observatory / synthetic field record")
    pdf.setFillColor(HexColor("#24312d"))
    pdf.setFont(FONT_NAME, 22)
    pdf.drawString(48, height - 82, title)
    y = height - 128
    for paragraph in paragraphs:
        pdf.setFont(FONT_NAME, 12.5)
        for line in wrap_text(paragraph, FONT_NAME, 12.5, width - 96):
            pdf.drawString(48, y, line)
            y -= 20
        y -= 16
    pdf.setFillColor(HexColor("#6a746d"))
    pdf.setFont(FONT_NAME, 9)
    pdf.drawString(48, 34, "Fictional material for local reading validation.")
    pdf.drawRightString(width - 48, 34, f"Page {page_no}")
    pdf.showPage()


def make_scan_image(path: Path, title: str, paragraphs: list[str], *, blur: int = 0, scale: int = 1) -> None:
    width, height = 1800 * scale, 2546 * scale
    image = Image.new("RGB", (width, height), "#fbfaf7")
    draw = ImageDraw.Draw(image)
    title_font = ImageFont.truetype(str(FONT_PATH), 70 * scale)
    body_font = ImageFont.truetype(str(FONT_PATH), 45 * scale)
    foot_font = ImageFont.truetype(str(FONT_PATH), 28 * scale)
    y = 150 * scale
    for line in _image_wrap(title, title_font, 1500 * scale, draw):
        draw.text((140 * scale, y), line, fill="#263b34", font=title_font)
        y += 96 * scale
    y += 95 * scale
    for paragraph in paragraphs:
        for line in _image_wrap(paragraph, body_font, 1500 * scale, draw):
            draw.text((140 * scale, y), line, fill="#1b211e", font=body_font)
            y += 76 * scale
        y += 74 * scale
    draw.text((140 * scale, 2370 * scale), "Fictional field record / image page", fill="#71766f", font=foot_font)
    if blur:
        image = image.filter(ImageFilter.GaussianBlur(blur))
    image.save(path)


def _image_wrap(text: str, font: ImageFont.FreeTypeFont, max_width: int, draw: ImageDraw.ImageDraw) -> list[str]:
    lines: list[str] = []
    current = ""
    for char in text:
        candidate = current + char
        if current and draw.textlength(candidate, font=font) > max_width:
            lines.append(current)
            current = char
        else:
            current = candidate
    if current:
        lines.append(current)
    return lines


def generate_native_lumen() -> None:
    path = PDF_ROOT / "native-lumen-observatory.pdf"
    pdf = canvas.Canvas(str(path), pagesize=A4, invariant=1)
    pdf.setTitle("Lumen Observatory Field Record")
    draw_native_page(pdf, 1, "Lumen corridor", [
        "A lumen corridor is the ratio between a station's measured dawn reflection and its own five-day clear-sky median.",
        "The value is a comparison aid for inspection. A corridor above one means that the station reflected more light than its recent local median.",
        "A lumen corridor is a comparison, not a forecast.",
    ])
    draw_native_page(pdf, 2, "Conditions of comparison", [
        "The ratio is comparable only when the mirror grade and the obstruction log match.",
        "It is a comparison aid for inspection, not a weather forecast. A changed mirror surface must be logged before the value is interpreted.",
        "The observatory recommends checking the station record before comparing two sites.",
    ])
    draw_native_page(pdf, 3, "Station 14 exception", [
        "At station 14, dust raised the ratio while the sky brightness stayed within its ordinary range.",
        "The case shows why a high ratio can be caused by a changed mirror condition. It is not evidence that the sky became brighter.",
        "A dust flag sends the station to inspection; it does not establish a weather event.",
    ])
    pdf.save()


def generate_scanned_river() -> None:
    pdf_path = PDF_ROOT / "scanned-river-glyphs.pdf"
    pdf = canvas.Canvas(str(pdf_path), pagesize=A4, invariant=1)
    specs = [
        ("River glyph score", [
            "The river glyph score is a visual comparison against the same bank at low water.",
            "It helps the cartographer decide which bend needs a closer look.",
        ]),
        ("Dry-bank condition", [
            "A score above 4 is meaningful only when the bank is dry and the camera angle is unchanged.",
            "The south bend reached 5 after a fresh clay slip covered the marker, so the score was not evidence of stronger current.",
            "这个分数是检查提示，不是水流强度的直接测量。",
        ]),
    ]
    for index, (title, paragraphs) in enumerate(specs, start=1):
        image_path = TMP_ROOT / f"river-{index}.png"
        make_scan_image(image_path, title, paragraphs)
        pdf.drawImage(str(image_path), 0, 0, width=A4[0], height=A4[1])
        pdf.showPage()
    pdf.save()


def generate_mixed_orbit() -> None:
    pdf_path = PDF_ROOT / "mixed-orbit-gardens.pdf"
    pdf = canvas.Canvas(str(pdf_path), pagesize=A4, invariant=1)
    draw_native_page(pdf, 1, "Orbit garden ratio", [
        "The orbit garden reflectance ratio compares the leaf panel with its matched matte tile.",
        "The ratio is used to decide whether the panel needs an inspection.",
    ])
    image_path = TMP_ROOT / "orbit-scan.png"
    make_scan_image(image_path, "Dampened tile condition", [
        "The ratio is valid only after the matte tile has been dampened for ten minutes.",
        "The scan page is an image record; the condition must be read from the page image or OCR output.",
    ])
    pdf.drawImage(str(image_path), 0, 0, width=A4[0], height=A4[1])
    pdf.showPage()

    width, height = landscape(A4)
    pdf.setPageSize((width, height))
    pdf.setFillColor(HexColor("#f4f1ea"))
    pdf.rect(0, 0, width, height, fill=1, stroke=0)
    pdf.setFillColor(HexColor("#24312d"))
    pdf.setFont(FONT_NAME, 21)
    pdf.drawString(48, height - 66, "Late-afternoon reflectance observations")
    pdf.setFont(FONT_NAME, 12)
    pdf.drawString(48, height - 94, "The plotted dots show a late-afternoon rise, but the figure does not identify a causal mechanism.")
    chart_left, chart_bottom, chart_width, chart_height = 86, 90, width - 160, height - 220
    pdf.setStrokeColor(HexColor("#526961"))
    pdf.line(chart_left, chart_bottom, chart_left, chart_bottom + chart_height)
    pdf.line(chart_left, chart_bottom, chart_left + chart_width, chart_bottom)
    pdf.setStrokeColor(HexColor("#a44f3f"))
    points = []
    for idx in range(10):
        x = chart_left + 70 + idx * (chart_width - 140) / 9
        y = chart_bottom + 70 + (idx * 11 + (idx % 3) * 9)
        points.append((x, y))
    for left, right in zip(points, points[1:]):
        pdf.line(left[0], left[1], right[0], right[1])
    for x, y in points:
        pdf.circle(x, y, 4, fill=1, stroke=0)
    pdf.setFillColor(HexColor("#5a675f"))
    pdf.setFont(FONT_NAME, 10)
    pdf.drawString(chart_left, chart_bottom - 28, "time after noon")
    pdf.drawString(chart_left - 4, chart_bottom + chart_height + 14, "ratio")
    pdf.drawString(48, 30, "Figure values are illustrative; the plot is not a causal model.")
    pdf.showPage()
    pdf.save()


def generate_low_ocr() -> None:
    pdf_path = PDF_ROOT / "low-ocr-mosaic.pdf"
    pdf = canvas.Canvas(str(pdf_path), pagesize=A4, invariant=1)
    image_path = TMP_ROOT / "mosaic-blurred.png"
    make_scan_image(image_path, "Mosaic lens record", [
        "The mosaic note uses a 0.6 reflectance cut-off only after the lens has been cleaned.",
        "The blurred field line must be checked against the image before treating it as a negative result.",
        "Field values: north 0.58 / east 0.6? / south 0.74. The small table is intentionally blurred and its three field values require visual confirmation.",
    ], blur=1, scale=1)
    pdf.drawImage(str(image_path), 0, 0, width=A4[0], height=A4[1])
    pdf.showPage()
    pdf.save()


def generate_pdfs() -> None:
    register_font()
    TMP_ROOT.mkdir(parents=True, exist_ok=True)
    generate_native_lumen()
    generate_scanned_river()
    generate_mixed_orbit()
    generate_low_ocr()


def write_text_materials() -> None:
    for relative_path, content in TEXT_DOCS.items():
        path = FIXTURE_ROOT / relative_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content.strip() + "\n", encoding="utf-8")


def validate_manifest(cases: list[dict]) -> None:
    assert len(cases) >= 30, len(cases)
    assert sum(item["split"] == "development" for item in cases) == 24
    assert sum(item["split"] == "holdout" for item in cases) == 12
    ids = [item["case_id"] for item in cases]
    assert len(ids) == len(set(ids)), "duplicate case_id"
    for item in cases:
        required = {"sourcepath", "mode", "understanding", "expected_checks", "required_evidence", "critical_evidence", "split"}
        missing = required - item.keys()
        assert not missing, (item["case_id"], missing)
        assert item["sourcepath"].startswith(("materials/", "pdf/"))
        assert item["mode"] in {"selection", "whole"}
        assert item["split"] in {"development", "holdout"}
        assert item["required_evidence"], item["case_id"]
        critical = [ref for ref in item["required_evidence"] if ref["critical"]]
        assert critical, item["case_id"]
        assert len(item["critical_evidence"]) == len(critical), item["case_id"]
        runtime_setup = item.get("runtimeSetup")
        if runtime_setup:
            setup_paths = set(runtime_setup.get("libraryPaths", runtime_setup.get("knowledge_paths", [])))
            ready_paths = set(runtime_setup.get("readyPaths", runtime_setup.get("ready_paths", [])))
            pending_paths = set(runtime_setup.get("pendingPaths", runtime_setup.get("pending_paths", [])))
            unavailable_paths = set(runtime_setup.get("unavailablePaths", runtime_setup.get("unavailable_paths", [])))
            assert ready_paths <= setup_paths, (item["case_id"], "ready path outside scope")
            assert pending_paths <= setup_paths, (item["case_id"], "pending path outside scope")
            assert unavailable_paths <= setup_paths, (item["case_id"], "unavailable path outside scope")
            assert ready_paths.isdisjoint(pending_paths), (item["case_id"], "ready and pending overlap")
            if runtime_setup.get("budget"):
                assert isinstance(runtime_setup["budget"].get("firstRoundInputTokens"), int)
                assert isinstance(runtime_setup["budget"].get("cumulativeInputTokens"), int)
        else:
            ready_paths = set()
            pending_paths = set()
            unavailable_paths = set()
        for ref in item["required_evidence"]:
            assert ref["sourcepath"].startswith(("materials/", "pdf/"))
            assert ref["quote"] and ref["role"]
            assert ref["expectedAvailability"] in {"retrievable", "unavailable"}, (item["case_id"], ref)
            if ref["expectedAvailability"] == "unavailable":
                assert runtime_setup and ref["sourcepath"] in unavailable_paths, (item["case_id"], ref)
                assert item["expected_checks"]["coverage"] != "complete", (item["case_id"], ref)
            elif runtime_setup:
                assert ref["sourcepath"] not in unavailable_paths, (item["case_id"], ref)
            if ref["sourcepath"] in TEXT_DOCS:
                assert ref["quote"] in TEXT_DOCS[ref["sourcepath"]], (item["case_id"], ref)
        for ref in item["critical_evidence"]:
            assert ref["critical"] is True
            assert any(
                all(ref.get(key) == candidate.get(key) for key in ("sourcepath", "page", "quote", "role", "expectedAvailability"))
                for candidate in item["required_evidence"]
            ), (item["case_id"], ref)
        if item["mode"] == "selection":
            assert item.get("selectionquote"), item["case_id"]
            if item["sourcepath"] in TEXT_DOCS:
                assert item["selectionquote"] in TEXT_DOCS[item["sourcepath"]], (item["case_id"], item["selectionquote"])
        assert "caseid" not in item["understanding"].lower()


def write_manifest() -> None:
    validate_manifest(CASES)
    manifest = {
        "schema_version": "knowledge-validation.v2",
        "fixture_batch": "phase0-synthetic-2026-10-17-contract-v2",
        "contract_version": "phase0-pre-tuning-v2",
        "frozen_before_retrieval_tuning": True,
        "freeze_date": "2026-10-17",
        "scoring_contract": {
            "retrievable_denominator_only": True,
            "unavailable_evidence_is_not_retrieval_success": True,
            "unavailable_critical_evidence_blocks_complete_status": True,
            "precheck_matching": "whitespace/case normalization may locate a gold fragment; final citations must use exact native canonical text",
        },
        "description": "Synthetic, fictional reading-understanding checks. Gold is outside the runtime fixture scan.",
        "runtime_exclusion": "The JSON manifest is outside examples/knowledge-validation/ and must never be indexed as source material.",
        "counts": {
            "total": len(CASES),
            "development": sum(item["split"] == "development" for item in CASES),
            "holdout": sum(item["split"] == "holdout" for item in CASES),
        },
        "cases": CASES,
    }
    MANIFEST_PATH.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def validate_pdf_shapes() -> None:
    expected = {
        "native-lumen-observatory.pdf": (3, [True, True, True]),
        "scanned-river-glyphs.pdf": (2, [False, False]),
        "mixed-orbit-gardens.pdf": (3, [True, False, True]),
        "low-ocr-mosaic.pdf": (1, [False]),
    }
    for filename, (pages, text_states) in expected.items():
        reader = PdfReader(PDF_ROOT / filename)
        assert len(reader.pages) == pages, (filename, len(reader.pages))
        actual = [bool((page.extract_text() or "").strip()) for page in reader.pages]
        assert actual == text_states, (filename, actual, text_states)


def main() -> None:
    FIXTURE_ROOT.mkdir(parents=True, exist_ok=True)
    MATERIAL_ROOT.mkdir(parents=True, exist_ok=True)
    PDF_ROOT.mkdir(parents=True, exist_ok=True)
    write_text_materials()
    generate_pdfs()
    write_manifest()
    validate_pdf_shapes()
    print(f"Generated {len(CASES)} cases: 24 development, 12 holdout")
    print(f"Manifest: {MANIFEST_PATH}")
    for path in sorted(PDF_ROOT.glob("*.pdf")):
        reader = PdfReader(path)
        states = [bool((page.extract_text() or "").strip()) for page in reader.pages]
        print(f"PDF: {path.relative_to(ROOT)} ({len(reader.pages)} pages; text pages={states})")


if __name__ == "__main__":
    main()
