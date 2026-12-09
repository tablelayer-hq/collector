-- name: Revenue
-- description: Revenue for the weekly business review
SELECT date_trunc('week', o.ordered_at) AS week, sum(o.gross_amount) AS revenue
FROM core.orders o
WHERE o.status IN ('completed', 'shipped')
GROUP BY 1
ORDER BY 1;
