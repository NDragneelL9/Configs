# Способности: сид-таблица ID (компа гард/хпал/элем/вар/суб)

ID проверены на живых логах MID S2 (сессии Murder Row / Kings' Rest / ToS,
кэш способностей KR). Триньеты и часть дефов зависят от сезона/талантов —
это **отправная точка**: подтверждай `scripts/discover.mjs` (инвентарь
кастов рана) и калибровкой минимальных интервалов (таланты укорачивают кд;
см. method.md).

## Major DPS кнопки (проверены сессиями)

| спек | кнопка | gameID | базовый кд | примечание |
| --- | --- | --- | --- | --- |
| Elemental | Ascendance | 114050 | 180с | `1219480` = «Venomcursed Ascendance», прок аффикса Guile — НЕ считать |
| Arms | Avatar | 107574 | 90с | фактические интервалы 52–125с |
| Subtlety | Shadow Blades | 121471 | 90с | алиас 279043 встречался в BFA-данжах |
| Guardian | Incarnation | 102558 | 150с | фактические интервалы 89–189с |
| Holy | Avenging Wrath | 31884 | 120с | |
| — | Heroism / Bloodlust | 32182 / 2825 | **600с** в MID | не 300! |

## Личные дефы (кд ~1.5–2 мин)

| спек | спелл | gameID | kind | примечание |
| --- | --- | --- | --- | --- |
| Guardian | Survival Instincts | 61336 | personal | главный деф гарда |
| Guardian | Barkskin | 22812 | personal | короткий кд (~60с) — учитывать как «мелкий» |
| Elemental | Astral Shift | 108271 | personal | ~90с |
| Elemental | Earth Elemental | 198103 | personal-big | 5 мин, сейв на тяжёлый пак |
| Arms | Die by the Sword | 118038 | personal | ~90с |
| Arms | Spell Reflection | 23920 | personal | короткий; в MID вернули |
| Subtlety | Cloak of Shadows | 31224 | personal | ~90–120с |
| Subtlety | Evasion | 5277 | physical | ~120с, физ-урон |
| Holy | Divine Protection | 498 | personal | ~90–120с |
| Holy | Blessing of Sacrifice | 6940 | external | ~120с, на танка/дд |
| Holy | Blessing of Protection | 1022 | external | 300с, физ-иммун |

Короткие/служебные (считать отдельно, не в матрице «больших» дефов):
Feint 1966, Frenzied Regeneration 22842, Crimson Vial 185311, Word of Glory
85673, Impending Victory 202168.

## Рейд-сейвы / групповые

| кто | спелл | gameID | примечание |
| --- | --- | --- | --- |
| Holy | Aura Mastery | 31821 | классика, ~180с |
| Arms | Rallying Cry | 97462 | групповой, ~150с |
| Holy | Lay on Hands | 633 | 10 мин (алиас 471195) |
| Elemental | Ancestral Guidance? | — | проверять discover-ом по билду |

## Триньеты и предметы (MID S2, из кэша KR)

On-use/прок-щиты видно в инвентаре кастов и в таблице урона/хила. Замеченные
в базе: Soulcoiler Ritual Vessel 1291894 (щит «Soulcoil Barrier» 1307578),
Unstable Felheart Crystal 1254339, Liquid Luster 1295132, Voracious Heart of
Ula'tek 1297761, Kalytha's Haunted Locket 96312, Shiny Pearl 162402,
Chowdar's Favorite Ribbon 1232024, Thorn Bloom 1237885, Void-touched Drums
1243972, Emergency Soul Link 1259646, Eternal Bond 1297326, Kindness of
Chi-Ji 440839. Зелья/фласки: Silvermoon Health Potion 1234768 /
Concentrated 1295247, Potion of Recklessness 1236994.

Правило: в config `defs` тринь кладётся с `kind: "trinket"` и пометкой,
прок ли это (проки в кастах не видны — тогда следи по applybuff от игрока).

## Опасные абилки врагов (по данжам, для config.danger)

- **Murder Row**: топоры босса-3 (Axe Toss) — 1214641 / 1214637 / 1214647 /
  1214663; касты боссов по именам: Kystia Manaheart, Zaen Bladesorrow,
  Xathuux the Annihilator, Lithiel Cinderfury.
- **Kings' Rest**: Bladestorm (King Timalji, «блидовик») 270927, Shadow
  Volley 1305982, Forked Lightning 1296719, Mortal Bleed 1297918, Blood
  Drain 1297970, Erupting Slam 1306049, Serpent Strike 1306761/1306763.
- **Temple of Sethraliss**: см. tos_note (опасных аоE-кастов мало, дефы
  больше по пакам).

Для нового данжа список всегда собирается discovery-ом: топ способностей
по урону в игроков (`table(dataType: DamageTaken)` + sources) + killingBlow
из Deaths.
