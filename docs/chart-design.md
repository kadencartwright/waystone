# Choosing a chart in Waystone

Start with the question someone needs to answer. A line makes change legible. A ranked bar makes a comparison legible. The table keeps the underlying observations available in both cases. Studio, dashboard tiles and shared reports use the same rendering code.

## Lines, areas and running totals

[PostHog’s trend charts](https://posthog.com/docs/product-analytics/trends/charts) separate a period’s value from a running tally. [Metabase’s chart settings](https://www.metabase.com/docs/latest/questions/visualizations/line-bar-and-area-charts) treat missing observations as an explicit display decision. [Tableau’s highlighter](https://help.tableau.com/current/pro/desktop/en-us/actions_highlight_highlighter.htm) keeps the surrounding data visible while someone follows one series.

- Use **Line** for a trajectory. Previous periods have dashed strokes. Hover over the legend to preview a series, or select its name to hold the highlight. Select it again to restore equal emphasis. The scale stays fixed.
- Use **Area** to emphasize magnitude from zero. Waystone draws translucent areas from a shared baseline. For additive contributions, choose **Stacked bars**. Explicit nulls break both lines and fills. A SQL query that omits a date entirely must supply that date with a null value to show a gap.
- Use **Cumulative** for additive measures in query order. A gap interrupts the stroke and leaves the running total unchanged until the next observation. A sum of daily unique people can count one person repeatedly. Waystone disables people drill-down on these totals.

[PostHog annotations](https://posthog.com/docs/data/annotations) anchor context to the period in question. Waystone pairs a marker with a dated note below the plot. Focus the plot and use the left and right arrows to move across observations, Home and End to reach the boundaries, and the up and down arrows to choose a series. Press Enter to inspect people when available.

## Grouped and stacked columns

[PostHog distinguishes comparisons from composition](https://posthog.com/docs/product-analytics/trends/charts). [Datawrapper explains the importance of a zero baseline](https://www.datawrapper.de/docs/why-our-column-and-bar-charts-start-at-zero). Grouped bars place values side by side. Stacks accumulate positive and negative values independently from zero. The solid zero line and lighter dashed guides keep the sign clear. Highlighting one series preserves the other segments and their positions.

## Funnels

Use **People at each step** to find where people leave an ordered sequence. [PostHog funnels](https://posthog.com/docs/product-analytics/funnels) separate conversion, drop-off and trends. [Power BI funnels](https://learn.microsoft.com/en-us/power-bi/visuals/power-bi-visualization-funnel-charts) compare each stage with both entry and the previous stage. Waystone puts both rates beside the bar. The solid portion shows who reached the step. Hatching shows the loss since the previous step.

In [Year in Review](examples.md#year-in-review), eight people opened the recap, six started and four finished within an hour. That’s 50% of openers and 66.7% of starters. Both transitions lost two people, so **Largest drop** lists both. With a breakdown, compare each group against its own starting count in the grid. The first qualifying event determines the group and starts a single clock for all two to five steps.

Choose **Drop-off** to compare losses before each named step or **Conversion over time** to follow final conversion by entry date. A zero starting count makes conversion undefined. If a SQL result rises between stages, the funnel shows amounts only.

## Paths and transition matrices

Choose **Paths → Consecutive event pairs** to ask what happened next. As in [PostHog user paths](https://posthog.com/docs/product-analytics/paths) and [Plotly’s Sankey diagrams](https://plotly.com/javascript/sankey-diagram/), ribbon width represents volume. A person who makes the same transition twice contributes two transitions and one distinct person. Hover over or focus an event to trace its connections. Select a ribbon or choose a pair from the list to inspect its count and share of outgoing transitions.

Switch to **Matrix** for close comparisons. Like a [Tableau highlight table](https://help.tableau.com/current/pro/desktop/en-us/buildexamples_highlight.htm), each cell combines color with an exact value. Read across a row to compare destinations from one source. The source event sets the breakdown. If results are truncated, shares use only returned pairs.

Both pairs and journeys filter events before ordering them by person. **Within a recorded session** additionally groups by `session_id` and excludes events without one. For SQL flows, return one row per pair in each group with `source`, `target`, a positive integer `value` and optional `series`. Each group can show up to 12 events per side.

## Journeys

Open → Play and Play → Share can come from different people. To follow a single sequence, choose **Paths → Journeys · first five steps**. [GA4 path exploration](https://support.google.com/analytics/answer/9317498?hl=en) and [Amplitude Journeys](https://amplitude.com/docs/analytics/charts/journeys/journeys-understand-visualizations) let readers explore branches. Waystone uses an [icicle chart](https://plotly.com/python/icicle-charts/) with one band per step. Each rectangle’s width shows its share of the focused branch. Choose a rectangle or use the ranked list to reach narrow branches. Select a breadcrumb or **All journeys** to zoom out.

Each person or recorded session contributes up to five matching events in the selected window, including repeats. The first event sets the breakdown. **End** means no further matching event was observed in that window. Step five is a cutoff, so activity after it is unknown. If results are truncated, shares use only returned journeys.

On supported local dashboards, admins can select **People** to inspect the exact sequence shown. For SQL journeys, return one row per sequence in each group with a JSON array of one to five event names as `label` (for example, `["Open","Play","Play"]`), a positive integer `value` and optional `series`.

## Scatter and categorical dots

[Power BI’s scatter and dot plots](https://learn.microsoft.com/en-us/power-bi/visuals/power-bi-visualization-scatter) distinguish two quantitative measures from observations along a category axis. Return numeric SQL columns named `label` and `value` for a proportional X axis. Points at X = 1, 2 and 100 then show the genuine separation between 2 and 100. Repeated X values remain distinct, with pointer selection by distance on both axes and keyboard navigation in X order. Text labels use evenly spaced categories in query order.

## Cohort retention and heatmaps

[PostHog retention](https://posthog.com/docs/product-analytics/retention) uses a grid to compare cohorts of different ages. [Amplitude’s retention calculations](https://amplitude.com/docs/analytics/charts/retention-analysis/retention-analysis-calculation) illustrate how incomplete intervals can change the eligible population. Waystone shows each observed rate alongside its retained and eligible counts. Compare down a column to hold cohort age constant. Follow one row to see how that cohort changes over time.

A 0–100% scale keeps retention colors comparable across reports. A striped dash marks an unavailable observation. A measured zero reads 0%. Other matrices with negative values use a symmetric orange-to-teal scale centered on zero. Exact values remain visible even without color, and both headers stay in view as the matrix scrolls.

## Pie and donut

[Power BI’s dashboard guidance](https://learn.microsoft.com/en-us/power-bi/create-reports/service-dashboards-design-tips) favors circular charts for a handful of meaningful parts of one whole. [PostHog’s proportion displays](https://posthog.com/docs/product-analytics/trends/charts) pair a part’s value with its share. Waystone orders slices by size and links each to its row on hover or focus. The donut center shows the total, then the highlighted share. For percentage inputs, the center starts with a count of parts and the rows retain their original percentages.

Use mutually exclusive, additive categories. Shares refer to the displayed rows, so check for truncated results. A zero total has no shares. Negative inputs fall back to a table. Choose horizontal bars for close values, many categories or rates with different denominators.

## Horizontal comparisons

[Power BI’s visualization guide](https://learn.microsoft.com/en-us/power-bi/visuals/power-bi-visualization-types-for-reports-and-q-and-a) recommends horizontal bars for long category names. Waystone aligns the labels, tracks and values across rows. Positive and negative bars share the same zero point. Start in query order, choose **Sort by value** for descending rank, then restore the original order when sequence matters.

## KPI and table

[Metabase’s number display](https://www.metabase.com/docs/latest/questions/visualizations/numbers) gives one measure visual priority. Waystone shows a single value when a query returns one numeric result row. Put the population and time period in the report title. Multiple rows stay in the table so the reader can see the individual observations.

[Metabase tables](https://www.metabase.com/docs/latest/questions/visualizations/table) and [Datawrapper’s in-cell charts](https://www.datawrapper.de/docs/how-to-add-bar-charts-line-charts-to-tables) combine exact values and visual comparisons. Waystone aligns numeric columns, adds subtle signed bars to the numeric `value` column, and keeps one scale across result pages. Select a heading to sort the returned rows ascending, descending, then back to query order. Missing values stay at the end of either sort. For a globally ordered subset of a larger result, order in SQL before applying the limit.
