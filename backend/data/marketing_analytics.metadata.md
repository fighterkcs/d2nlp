# Data dictionary: Marketing Analytics

E-commerce marketing performance data: paid campaigns, the customers they acquire, the orders those customers place and the products in each order. Used to measure revenue, ROI/ROAS, acquisition and retention by channel, campaign, city and product category.

- **File:** `marketing_analytics.db` (124 KB)
- **Tables:** 4 · **Total rows:** 1,269
- One row per campaign / customer / order / order line. Amounts are in the store currency (not stated in the data).
- Orders Sep–Dec 2026; customer signups Apr–Sep 2026; campaigns started Sep–Oct 2026.
- **Profiled:** 2026-12-07T08:31:30.005Z

## Relationships

| From | To | Type |
|---|---|---|
| `order_items.order_id` | `orders.id` | many-to-one |
| `orders.campaign_id` | `campaigns.id` | many-to-one |
| `orders.customer_id` | `customers.id` | many-to-one |

## campaigns

Marketing campaigns with their planned budget and actual spend.

Rows: **6** · Grain: one row per campaign · Primary key: `id`

| Column | Type | Role | Description | Profile |
|---|---|---|---|---|
| `id` | TEXT | identifier | Campaign identifier (camp_01 …). | 6 distinct |
| `name` | TEXT | dimension | Human-readable campaign name. | YouTube Tech Creators (1), Weekly Retention Digest (1), Meta Dynamic Retargeting (1), LinkedIn B2B Outreach (1), Google Search Brand (1), Festive Insta Reels (1) |
| `utm_source` | TEXT | dimension | Traffic source / platform the campaign runs on. | youtube (1), linkedin (1), instagram (1), google (1), facebook (1), email (1) |
| `channel_type` | TEXT | dimension | Marketing channel group (Paid Social, Paid Search, Email Marketing, Influencer). | Paid Social (3), Paid Search (1), Influencer (1), Email Marketing (1) |
| `budget` | REAL | measure | Planned budget for the campaign. | min 3500, max 18000, avg 10666.67 |
| `spend` | REAL | measure | Amount actually spent so far. Use this (not budget) for ROI, ROAS and CAC. | min 2900, max 16450, avg 9608.33 |
| `start_date` | TEXT | date | Date the campaign started (YYYY-MM-DD). | 2026-09-01 → 2026-10-15 |
| `status` | TEXT | dimension | Campaign lifecycle status: active, completed or paused. NOT an order status. | active (4), paused (1), completed (1) |

## customers

Customers and how they were acquired.

Rows: **120** · Grain: one row per customer · Primary key: `id`

| Column | Type | Role | Description | Profile |
|---|---|---|---|---|
| `id` | TEXT | identifier | Customer identifier (cust_001 …). | 120 distinct |
| `name` | TEXT | text | Customer full name. | 94 distinct |
| `city` | TEXT | dimension | Customer city. | Hyderabad (37), Mumbai (29), Bangalore (24), Pune (15), Delhi (10), Chennai (5) |
| `signup_date` | TEXT | date | Date the customer signed up (YYYY-MM-DD). | 2026-04-11 → 2026-09-03 |
| `segment` | TEXT | dimension | Customer value segment: standard, returning or vip. | returning (47), standard (45), vip (28) |
| `acquisition_channel` | TEXT | dimension | utm_source that first brought the customer in. | instagram (39), google (30), facebook (15), email (14), youtube (12), organic (10) |

## order_items

Line items (products) within each order.

Rows: **693** · Grain: one row per product line in an order · Primary key: `id`

| Column | Type | Role | Description | Profile |
|---|---|---|---|---|
| `id` | INTEGER | identifier | Line item identifier. | 693 distinct |
| `order_id` | TEXT | foreign_key | Parent order (→ orders.id). | → `orders.id`; 450 distinct |
| `category` | TEXT | dimension | Product category: Apparel, Electronics, Fitness or Home. | Fitness (189), Apparel (180), Electronics (175), Home (149) |
| `product_name` | TEXT | dimension | Product name. | Resistance Bands Set (67), Yoga Mat (66), Desk Lamp Pro (64), Running Tee (63), Performance Hoodie (63), Smart Bottle (56), Travel Jacket (54), Ergonomic Stand (50), Wireless Earbuds (49), Smart Watch (43), Portable Speaker (42), USB-C Hub (41), Air Purifier Mini (35) |
| `qty` | INTEGER | measure | Units of the product in this line. | min 1, max 3, avg 1.28 |
| `unit_price` | REAL | measure | List price per unit before order-level discount. | min 24.99, max 149.99, avg 65.57 |

## orders

Customer orders, attributed to a campaign when one drove the order.

Rows: **450** · Grain: one row per order · Primary key: `id`

| Column | Type | Role | Description | Profile |
|---|---|---|---|---|
| `id` | TEXT | identifier | Order identifier (ord_0001 …). | 450 distinct |
| `customer_id` | TEXT | foreign_key | The customer who placed the order (→ customers.id). | → `customers.id`; 117 distinct |
| `campaign_id` | TEXT | foreign_key | Campaign that drove the order (→ campaigns.id). NULL for organic / unattributed orders — use LEFT JOIN to keep them. | → `campaigns.id`; 6 distinct; 46 nulls |
| `utm_source` | TEXT | dimension | Traffic source of the order, including 'organic' for unpaid traffic. | instagram (130), google (117), youtube (53), email (50), organic (46), facebook (37), linkedin (17) |
| `is_first_order` | INTEGER | flag | 1 if this was the customer's first ever order, else 0. | 0 (333), 1 (117) |
| `status` | TEXT | dimension | Order status: completed, cancelled or refunded. Revenue normally counts only completed orders. | completed (382), cancelled (37), refunded (31) |
| `discount_applied` | REAL | measure | Discount amount taken off this order. | min 0, max 25, avg 5.61 |
| `order_total` | REAL | measure | Net amount paid for the order after discount (item subtotal − discount_applied). | min 10, max 779.93, avg 124.34 |
| `order_date` | TEXT | date | Order timestamp (YYYY-MM-DD HH:MM:SS). | 2026-09-07 15:34:00 → 2026-12-07 06:05:00 |

## Business metrics

### revenue

Net revenue from completed orders.

```sql
SUM(CASE WHEN orders.status = 'completed' THEN orders.order_total ELSE 0 END)
```

### gross_merchandise_value

Product value of line items before order-level discounts (all order statuses).

```sql
SUM(order_items.qty * order_items.unit_price)
```

### order_count

Number of orders.

```sql
COUNT(DISTINCT orders.id)
```

### average_order_value

Revenue per completed order.

```sql
ROUND(SUM(CASE WHEN orders.status='completed' THEN orders.order_total END) / NULLIF(COUNT(CASE WHEN orders.status='completed' THEN 1 END), 0), 2)
```

### roas

Return on ad spend per campaign = completed revenue ÷ campaign spend. Aggregate revenue per campaign FIRST, then divide by campaigns.spend (spend is one value per campaign — never SUM it across joined order rows).

```sql
WITH r AS (SELECT campaign_id, SUM(order_total) AS revenue FROM orders WHERE status='completed' GROUP BY campaign_id) SELECT c.name, ROUND(COALESCE(r.revenue,0) / NULLIF(c.spend,0), 2) AS roas FROM campaigns c LEFT JOIN r ON r.campaign_id = c.id
```

### cac

Customer acquisition cost per campaign = spend ÷ number of first orders attributed to the campaign.

```sql
WITH f AS (SELECT campaign_id, COUNT(*) AS new_customers FROM orders WHERE is_first_order = 1 GROUP BY campaign_id) SELECT c.name, ROUND(c.spend / NULLIF(f.new_customers,0), 2) AS cac FROM campaigns c LEFT JOIN f ON f.campaign_id = c.id
```

### budget_utilisation

Share of planned budget already spent.

```sql
ROUND(100.0 * campaigns.spend / NULLIF(campaigns.budget, 0), 1)
```

### cancellation_rate

Percent of orders cancelled or refunded.

```sql
ROUND(100.0 * SUM(CASE WHEN orders.status IN ('cancelled','refunded') THEN 1 ELSE 0 END) / COUNT(*), 1)
```

### repeat_order_share

Percent of orders placed by customers who had ordered before.

```sql
ROUND(100.0 * SUM(CASE WHEN orders.is_first_order = 0 THEN 1 ELSE 0 END) / COUNT(*), 1)
```

## Business rules

- Revenue means completed orders only unless the user says otherwise.
- Organic orders have campaign_id NULL and utm_source 'organic'; LEFT JOIN campaigns so they are not dropped.
- campaigns.status (active/completed/paused) is unrelated to orders.status (completed/cancelled/refunded).
- campaigns.spend is one value per campaign: aggregate orders per campaign first, then join, to avoid multiplying spend.
- Revenue by product category must use order_items (qty * unit_price), because order_total is per order, not per product.

## Example questions

- What is the total revenue from completed orders?
- Which campaign has the best ROAS?
- Show the monthly revenue trend
- Revenue share by utm source
- What is the customer acquisition cost per campaign?
- Top 5 products by units sold
- Cancellation rate by channel
- Which city has the most VIP customers?
