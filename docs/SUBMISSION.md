# Alaav · Winter Hacks 2026

On cold nights, Delhi outreach teams need a way to coordinate scarce shelter places. Alaav lets a dispatcher review field reports, inspect weather-based risk factors, compare placements and hold a suitable bed or family room.

In a reproducible cold-wave simulation, 60 reports represented 74 people competing for 32 slots. All three methods placed 43 people. First come left four critical-risk people outside. Sorting by risk and Alaav both brought that to zero. Compared with risk-first nearest placement, Alaav matched six medical cases to medical desks instead of two and reduced estimated trip minutes from 602.9 to 489.4.

The serverless design uses CloudFront, private S3, API Gateway and Lambda. DynamoDB conditional writes protect inventory, EventBridge schedules reconciliation and DynamoDB Streams trigger SNS notifications through Lambda. Nova Lite assists field extraction, with deterministic rules and dispatcher review. The min-cost flow solver makes the placement recommendations.

The data is illustrative. The score needs field validation and the travel estimates use distance. A real pilot would require staff access controls and privacy review.

AI disclosure: Claude assisted with ideation, architecture, code, tests and documentation. ChatGPT assisted with technical review, debugging, regression tests, benchmarking and drafting. Nova Lite is the configured runtime model.
