INSERT INTO cms_sections(key,label,is_enabled,sort_order) VALUES
  ('hero','Hero slider',true,1),('featured_stores','Featured stores',true,2),('flash_sales','Flash sales',true,3),
  ('categories','Popular categories',true,4),('best_selling','Best selling',true,5),('new_arrivals','New arrivals',true,6),
  ('recommended','Recommended',true,7),('following_shops','Shops you follow',true,8),('blog','Blog',true,9)
ON CONFLICT (key) DO UPDATE SET label=EXCLUDED.label, sort_order=EXCLUDED.sort_order;
