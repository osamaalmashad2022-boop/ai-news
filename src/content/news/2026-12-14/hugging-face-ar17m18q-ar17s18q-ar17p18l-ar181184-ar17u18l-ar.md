---
title: "آي بي إم ريسيرش تقدم تقنية Programmatic Inference لتقييم وصيانة مخرجات الذكاء الاصطناعي برمجياً"
summary: "كشفت أبحاث IBM عن إطار عمل جديد يسمى Programmatic Inference (ProgInf) يتيح تحويل طلبات المستخدمين إلى برامج بلغة بايثون للتحقق التلقائي من الشروط المستهدفة. يعتمد النظام على مكتبة Mellea المفتوحة المصدر ونموذج Granite 4.1 للحد من أخطاء المخرجات."
category: "الأبحاث"
tags: ["Ibm Research","Granite 4.1","Mellea","Proginf","Python"]
sourceName: "Hugging Face"
sourceUrl: "https://huggingface.co/blog/ibm-research/programmatic-inference"
publishedAt: "2026-12-14T21:49:44.000Z"
importance: 4
toolsMentioned: ["ProgInf","Mellea"]
---

### آلية العمل والتحقق التلقائي

قدم فريق **IBM Research** منهجية جديدة تحمل اسم **Programmatic Inference (ProgInf)** لمعالجة مشكلة عدم التزام النماذج اللغوية الدقيقة ببعض شروط القيود المدخلة (مثل عدد الكلمات أو الترتيب).

* **مكونات النظام:** يتكون النظام من جزأين أساسيين:
  1. **مولد البرامج (Program Generator):** ينشئ برنامج بايثون خاص بكل طلب باستخدام محول LoRA مع نموذج **Granite 4.1**.
  2. **المنفذ (Executor):** ينفذ استدعاءات النموذج الأساسي لتقييم وصحة المخرجات.
* **استخدام مكتبة Mellea:** تعتمد البرامج المكتوبة على مكتبة **Mellea** المفتوحة المصدر لإجراء فحوصات وتعديل الإجابات تلقائياً عند إخفاق الفحص حتى الوصول لميزانية محددة من المحاولات.
