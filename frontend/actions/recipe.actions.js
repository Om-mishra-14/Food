"use server";

import { checkUser } from "@/lib/checkUser";
import { findDishPhoto, openai, parseJsonLoose } from "@/lib/strapi";

const STRAPI_URL =
  process.env.NEXT_PUBLIC_STRAPI_URL || "https://food-backend-e25g.onrender.com";
const STRAPI_API_TOKEN = process.env.STRAPI_API_TOKEN;
const UNSPLASH_ACCESS_KEY = process.env.UNSPLASH_ACCESS_KEY;

function parseIntSafe(value, fallback = null) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.round(value));
  const m = String(value ?? "").match(/\d+(?:\.\d+)?/);
  if (!m) return fallback;
  const n = Math.round(parseFloat(m[0]));
  return Number.isFinite(n) ? Math.max(0, n) : fallback;
}

function toStrapiBlocks(desc) {
  if (Array.isArray(desc)) return desc;
  const text = String(desc || "").trim();
  if (!text) return [];
  return [{ type: "paragraph", children: [{ type: "text", text }] }];
}

function recipeErrorMessage(error) {
  const status = error?.status;
  const code = error?.code || error?.error?.code;
  if (code === "MISSING_OPENAI_API_KEY") {
    return "Recipe generation isn't configured on the server (missing OPENAI_API_KEY).";
  }
  if (status === 401 || code === "invalid_api_key") {
    return "Recipe AI API key is invalid or expired.";
  }
  if (status === 429 || code === "insufficient_quota" || code === "rate_limit_exceeded") {
    return "Our AI chef is busy or out of quota. Please try again in a moment.";
  }
  return "Failed to generate recipe. Please try again.";
}

function storeRecipeImage(documentId, imageUrl) {
  fetch(`${STRAPI_URL}/api/recipes/${documentId}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${STRAPI_API_TOKEN}` },
    body: JSON.stringify({ data: { imageUrl } }),
  }).catch(() => {});
}

// Helper function to normalize recipe title
function normalizeTitle(title) {
  return title
    .trim()
    .split(" ")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

// Helper function to fetch image from Unsplash
async function fetchRecipeImage(recipeName) {
  try {
    if (!UNSPLASH_ACCESS_KEY) {
      console.warn("⚠️ UNSPLASH_ACCESS_KEY not set, skipping image fetch");
      return "";
    }

    const searchQuery = `${recipeName}`;
    const response = await fetch(
      `https://api.unsplash.com/search/photos?query=${encodeURIComponent(
        searchQuery,
      )}&per_page=1&orientation=landscape`,
      {
        headers: {
          Authorization: `Client-ID ${UNSPLASH_ACCESS_KEY}`,
        },
      },
    );

    if (!response.ok) {
      console.error("❌ Unsplash API error:", response.statusText);
      return "";
    }

    const data = await response.json();

    if (data.results && data.results.length > 0) {
      const photo = data.results[0];
      console.log("✅ Found Unsplash image:", photo.urls.regular);
      return photo.urls.regular;
    }

    console.log("ℹ️ No Unsplash image found for:", recipeName);
    return "";
  } catch (error) {
    console.error("❌ Error fetching Unsplash image:", error);
    return "";
  }
}

// Get or generate recipe details
export async function getOrGenerateRecipe(input) {
  try {
    const user = await checkUser();
    if (!user) {
      return {
        success: false,
        error: "Couldn't verify your account. Please sign in again or retry in a moment.",
      };
    }

    const recipeName =
      typeof input?.get === "function" ? input.get("recipeName") : input?.recipeName;
    // Optional photo to use instead of an Unsplash search (e.g. a TheMealDB thumbnail)
    const imageOverride =
      (typeof input?.get === "function" ? input.get("imageUrl") : input?.imageUrl) || "";
    if (!recipeName || !String(recipeName).trim()) {
      return { success: false, error: "Recipe name is required." };
    }

    // Normalize the title (e.g., "apple cake" → "Apple Cake")
    const normalizedTitle = normalizeTitle(String(recipeName));
    console.log("🔍 Searching for recipe:", normalizedTitle);

    const isPro = user.subscriptionTier === "pro";

    // Step 1: Check if recipe already exists in DB (case-insensitive search)
    let searchResponse = null;
    try {
      searchResponse = await fetch(
        `${STRAPI_URL}/api/recipes?filters[title][$eqi]=${encodeURIComponent(
          normalizedTitle,
        )}&populate=*`,
        {
          headers: {
            Authorization: `Bearer ${STRAPI_API_TOKEN}`,
          },
          cache: "no-store",
        },
      );
    } catch (err) {
      console.error("Strapi recipe lookup failed:", err?.message);
    }

    if (searchResponse?.ok) {
      const searchData = await searchResponse.json();

      if (searchData.data && searchData.data.length > 0) {
        console.log("✅ Recipe found in database:", searchData.data[0].id);

        let isSaved = false;
        try {
          const savedRecipeResponse = await fetch(
            `${STRAPI_URL}/api/saved-recipes?filters[user][id][$eq]=${user.id}&filters[recipe][id][$eq]=${searchData.data[0].id}`,
            {
              headers: {
                Authorization: `Bearer ${STRAPI_API_TOKEN}`,
              },
              cache: "no-store",
            },
          );
          if (savedRecipeResponse.ok) {
            const savedData = await savedRecipeResponse.json();
            isSaved = savedData.data && savedData.data.length > 0;
          }
        } catch {}

        const found = searchData.data[0];
        // Older recipes were saved without a photo: find one and store it.
        if (!found.imageUrl) {
          found.imageUrl = imageOverride || (await findDishPhoto(found.title));
          if (found.imageUrl && found.documentId) storeRecipeImage(found.documentId, found.imageUrl);
        }

        return {
          success: true,
          recipe: found,
          recipeId: found.id,
          isSaved,
          fromDatabase: true,
          isPro,
          message: "Recipe loaded from database",
        };
      }
    }

    console.log("🤖 Recipe not found, generating with ChatGPT...");

    const prompt = `
    You are a professional chef and recipe expert. Generate a detailed recipe for: "${normalizedTitle}"
    
    CRITICAL: The "title" field MUST be EXACTLY: "${normalizedTitle}" (no changes, no additions like "Classic" or "Easy")
    
    Return ONLY a valid JSON object with this exact structure (no markdown, no explanations):
    {
      "title": "${normalizedTitle}",
      "description": "Brief 2-3 sentence description of the dish",
      "category": "Must be ONE of these EXACT values: breakfast, lunch, dinner, snack, dessert",
      "cuisine": "Must be ONE of these EXACT values: italian, chinese, mexican, indian, american, thai, japanese, mediterranean, french, korean, vietnamese, spanish, greek, turkish, moroccan, brazilian, caribbean, middle-eastern, british, german, portuguese, other",
      "prepTime": "Time in minutes (number only)",
      "cookTime": "Time in minutes (number only)",
      "servings": "Number of servings (number only)",
      "ingredients": [
        {
          "item": "ingredient name",
          "amount": "quantity with unit",
          "category": "Protein|Vegetable|Spice|Dairy|Grain|Other"
          }
          ],
          "instructions": [
            {
              "step": 1,
              "title": "Brief step title",
              "instruction": "Detailed step instruction",
              "tip": "Optional cooking tip for this step",
              "timerMinutes": "Minutes to set a timer for if this step involves waiting (number), otherwise 0"
              }
              ],
              "nutrition": {
                "calories": "calories per serving",
                "protein": "grams",
                "carbs": "grams",
                "fat": "grams"
                },
                "tips": [
    "General cooking tip 1",
    "General cooking tip 2",
    "General cooking tip 3"
    ],
    "substitutions": [
      {
        "original": "ingredient name",
        "alternatives": ["substitute 1", "substitute 2"]
        }
        ],
    "dietTags": {
      "vegetarian": false,
      "vegan": false,
      "glutenFree": false,
      "containsNuts": false,
      "containsDairy": false,
      "spiceLevel": "0 (no heat) to 3 (hot)"
    },
    "leftoverIdea": "One sentence on how to use up leftovers the next day"
        }
        
        IMPORTANT RULES FOR CATEGORY:
- Breakfast items (pancakes, eggs, cereal, etc.) → "breakfast"
- Main meals for midday (sandwiches, salads, pasta, etc.) → "lunch"
- Main meals for evening (heavier dishes, roasts, etc.) → "dinner"
- Light items between meals (chips, crackers, fruit, etc.) → "snack"
- Sweet treats (cakes, cookies, ice cream, etc.) → "dessert"

IMPORTANT RULES FOR CUISINE:
- Use lowercase only
- Pick the closest match from the allowed values
- If uncertain, use "other"

Guidelines:
- Make ingredients realistic and commonly available
- Instructions should be clear and beginner-friendly
- Include 6-10 detailed steps
- Provide practical cooking tips
- Estimate realistic cooking times
- Keep total instructions under 12 steps
`;

    let recipeData;
    try {
      const response = await openai().responses.create({
        model: "gpt-4.1-mini",
        input: prompt,
      });
      recipeData = parseJsonLoose(response.output_text);
    } catch (aiError) {
      console.error("Failed to generate/parse recipe:", {
        status: aiError?.status,
        code: aiError?.code || aiError?.error?.code,
        message: aiError?.message,
      });
      return { success: false, error: recipeErrorMessage(aiError) };
    }

    if (!recipeData || typeof recipeData !== "object") {
      return { success: false, error: "Failed to generate recipe. Please try again." };
    }

    // FORCE the title to be our normalized version
    recipeData.title = normalizedTitle;
    recipeData.ingredients = Array.isArray(recipeData.ingredients) ? recipeData.ingredients : [];
    recipeData.instructions = Array.isArray(recipeData.instructions) ? recipeData.instructions : [];
    recipeData.prepTime = parseIntSafe(recipeData.prepTime, 15);
    recipeData.cookTime = parseIntSafe(recipeData.cookTime, 20);
    recipeData.servings = parseIntSafe(recipeData.servings, 2) || 2;

    // Validate and sanitize category
    const validCategories = [
      "breakfast",
      "lunch",
      "dinner",
      "snack",
      "dessert",
    ];
    const category = validCategories.includes(
      recipeData.category?.toLowerCase(),
    )
      ? recipeData.category.toLowerCase()
      : "dinner";

    // Validate and sanitize cuisine (match Strapi enum, including "middle - eastern")
    const validCuisines = [
      "italian",
      "chinese",
      "mexican",
      "indian",
      "american",
      "thai",
      "japanese",
      "mediterranean",
      "french",
      "korean",
      "vietnamese",
      "spanish",
      "greek",
      "turkish",
      "moroccan",
      "brazilian",
      "caribbean",
      "middle-eastern",
      "british",
      "german",
      "portuguese",
      "other",
    ];
    const rawCuisine = recipeData.cuisine?.toLowerCase().trim();
    const cuisine = validCuisines.includes(rawCuisine) ? rawCuisine : "other";
    const strapiCuisine = cuisine === "middle-eastern" ? "middle - eastern" : cuisine;

    // Step 3: Fetch image from Unsplash
    console.log("🖼️ Fetching image from Unsplash...");
    const imageUrl =
      imageOverride || (await fetchRecipeImage(normalizedTitle)) || (await findDishPhoto(normalizedTitle));

    // Step 4: Save generated recipe to database (non-fatal if Strapi rejects or is waking up)
    const strapiRecipeData = {
      data: {
        title: normalizedTitle,
        description: toStrapiBlocks(recipeData.description),
        cuisine: strapiCuisine,
        category,
        ingredients: recipeData.ingredients,
        instructions: recipeData.instructions,
        prepTime: recipeData.prepTime,
        cookTime: recipeData.cookTime,
        servings: recipeData.servings,
        nutrition: recipeData.nutrition || null,
        tips: Array.isArray(recipeData.tips) ? recipeData.tips : [],
        substitution: Array.isArray(recipeData.substitutions) ? recipeData.substitutions : [],
        dietTags: recipeData.dietTags || null,
        leftoverIdea: recipeData.leftoverIdea ? String(recipeData.leftoverIdea) : null,
        imageUrl: imageUrl || "",
        isPublic: true,
        users_permissions_user: user.id,
      },
    };

    console.log(
      "📤 Saving new recipe to database with title:",
      normalizedTitle,
    );

    let recipeId = null;
    try {
      const createRecipeResponse = await fetch(`${STRAPI_URL}/api/recipes`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${STRAPI_API_TOKEN}`,
        },
        body: JSON.stringify(strapiRecipeData),
      });

      if (!createRecipeResponse.ok) {
        const errorText = await createRecipeResponse.text();
        console.error("Strapi POST /api/recipes failed:", createRecipeResponse.status, errorText);
      } else {
        const createdRecipe = await createRecipeResponse.json();
        recipeId = createdRecipe?.data?.id ?? null;
        console.log("✅ Recipe saved to database:", recipeId);
      }
    } catch (saveError) {
      console.error("Strapi save error (returning generated recipe anyway):", saveError?.message);
    }

    return {
      success: true,
      recipe: {
        ...recipeData,
        title: normalizedTitle,
        category,
        cuisine,
        imageUrl: imageUrl || "",
      },
      recipeId,
      isSaved: false,
      fromDatabase: false,
      recommendationsLimit: isPro ? "unlimited" : 5,
      isPro,
      message: recipeId
        ? "Recipe generated and saved successfully!"
        : "Recipe generated successfully!",
    };
  } catch (error) {
    console.error("❌ Error in getOrGenerateRecipe:", error);
    return { success: false, error: recipeErrorMessage(error) };
  }
}

// Save recipe to user's collection (bookmark)
export async function saveRecipeToCollection(formData) {
  try {
    const user = await checkUser();
    if (!user) {
      throw new Error("User not authenticated");
    }

    const recipeId = formData.get("recipeId");
    if (!recipeId) {
      throw new Error("Recipe ID is required");
    }

    // Check if already saved
    const existingResponse = await fetch(
      `${STRAPI_URL}/api/saved-recipes?filters[user][id][$eq]=${user.id}&filters[recipe][id][$eq]=${recipeId}`,
      {
        headers: {
          Authorization: `Bearer ${STRAPI_API_TOKEN}`,
        },
        cache: "no-store",
      },
    );

    if (existingResponse.ok) {
      const existingData = await existingResponse.json();
      if (existingData.data && existingData.data.length > 0) {
        return {
          success: true,
          alreadySaved: true,
          message: "Recipe is already in your collection",
        };
      }
    }

    // Create saved recipe relation
    const saveResponse = await fetch(`${STRAPI_URL}/api/saved-recipes`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${STRAPI_API_TOKEN}`,
      },
      body: JSON.stringify({
        data: {
          user: user.id,
          recipe: recipeId,
          savedAt: new Date().toISOString(),
        },
      }),
    });

    if (!saveResponse.ok) {
      const errorText = await saveResponse.text();
      console.error("❌ Failed to save recipe:", errorText);
      throw new Error("Failed to save recipe to collection");
    }

    const savedRecipe = await saveResponse.json();
    console.log("✅ Recipe saved to user collection:", savedRecipe.data.id);

    return {
      success: true,
      alreadySaved: false,
      savedRecipe: savedRecipe.data,
      message: "Recipe saved to your collection!",
    };
  } catch (error) {
    console.error("❌ Error saving recipe to collection:", error);
    throw new Error(error.message || "Failed to save recipe");
  }
}

// Remove recipe from user's collection (unbookmark)
export async function removeRecipeFromCollection(formData) {
  try {
    const user = await checkUser();
    if (!user) {
      throw new Error("User not authenticated");
    }

    const recipeId = formData.get("recipeId");
    if (!recipeId) {
      throw new Error("Recipe ID is required");
    }

    // Find saved recipe relation
    const searchResponse = await fetch(
      `${STRAPI_URL}/api/saved-recipes?filters[user][id][$eq]=${user.id}&filters[recipe][id][$eq]=${recipeId}`,
      {
        headers: {
          Authorization: `Bearer ${STRAPI_API_TOKEN}`,
        },
        cache: "no-store",
      },
    );

    if (!searchResponse.ok) {
      throw new Error("Failed to find saved recipe");
    }

    const searchData = await searchResponse.json();

    if (!searchData.data || searchData.data.length === 0) {
      return {
        success: true,
        message: "Recipe was not in your collection",
      };
    }

    // Delete saved recipe relation
    const savedRecipeId = searchData.data[0].id;
    const deleteResponse = await fetch(
      `${STRAPI_URL}/api/saved-recipes/${savedRecipeId}`,
      {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${STRAPI_API_TOKEN}`,
        },
      },
    );

    if (!deleteResponse.ok) {
      throw new Error("Failed to remove recipe from collection");
    }

    console.log("✅ Recipe removed from user collection");

    return {
      success: true,
      message: "Recipe removed from your collection",
    };
  } catch (error) {
    console.error("❌ Error removing recipe from collection:", error);
    throw new Error(error.message || "Failed to remove recipe");
  }
}

// Get recipes based on pantry ingredients
export async function getRecipesByPantryIngredients() {
  try {
    const user = await checkUser();
    if (!user) {
      throw new Error("User not authenticated");
    }
    const isPro = user.subscriptionTier === "pro";

    // Get user's pantry items
    const pantryResponse = await fetch(
      `${STRAPI_URL}/api/pantry-items?filters[owner][id][$eq]=${user.id}`,
      {
        headers: {
          Authorization: `Bearer ${STRAPI_API_TOKEN}`,
        },
        cache: "no-store",
      },
    );

    if (!pantryResponse.ok) {
      throw new Error("Failed to fetch pantry items");
    }

    const pantryData = await pantryResponse.json();

    if (!pantryData.data || pantryData.data.length === 0) {
      return {
        success: false,
        message: "Your pantry is empty. Add ingredients first!",
      };
    }

    const ingredients = pantryData.data.map((item) => item.name).join(", ");

    console.log("🥘 Finding recipes for ingredients:", ingredients);
    const prompt = `
You are a professional chef. Given these available ingredients: ${ingredients}

Suggest 5 recipes that can be made primarily with these ingredients. It's okay if the recipes need 1-2 common pantry staples (salt, pepper, oil, etc.) that aren't listed.

Return ONLY a valid JSON array (no markdown, no explanations):
[
  {
    "title": "Recipe name",
    "description": "Brief 1-2 sentence description",
    "matchPercentage": 85,
    "missingIngredients": ["ingredient1", "ingredient2"],
    "category": "breakfast|lunch|dinner|snack|dessert",
    "cuisine": "italian|chinese|mexican|etc",
    "prepTime": 20,
    "cookTime": 30,
    "servings": 4
  }
]

Rules:
- matchPercentage should be 70-100% (how many listed ingredients are used)
- missingIngredients should be common items or optional additions
- Sort by matchPercentage descending
- Make recipes realistic and delicious
`;

    const response = await openai().responses.create({
      model: "gpt-4.1-mini",
      input: prompt,
    });

    const text = response.output_text;

    let recipeSuggestions;
    try {
      recipeSuggestions = parseJsonLoose(text);
    } catch (parseError) {
      console.error("Failed to parse recipe suggestions:", text, parseError?.message);
      throw new Error(
        "Failed to generate recipe suggestions. Please try again.",
      );
    }

    return {
      success: true,
      recipes: recipeSuggestions,
      ingredientsUsed: ingredients,
      recommendationsLimit: isPro ? "unlimited" : 5,
      message: `Found ${recipeSuggestions.length} recipes you can make!`,
    };
  } catch (error) {
    console.error("❌ Error in getRecipesByPantryIngredients:", error);
    throw new Error(error.message || "Failed to get recipe suggestions");
  }
}

// Get user's saved recipes
export async function getSavedRecipes() {
  try {
    const user = await checkUser();
    if (!user) {
      throw new Error("User not authenticated");
    }

    // Fetch saved recipes with populated recipe data
    const response = await fetch(
      `${STRAPI_URL}/api/saved-recipes?filters[user][id][$eq]=${user.id}&populate[recipe][populate]=*&sort=savedAt:desc`,
      {
        headers: {
          Authorization: `Bearer ${STRAPI_API_TOKEN}`,
        },
        cache: "no-store",
      },
    );

    if (!response.ok) {
      throw new Error("Failed to fetch saved recipes");
    }

    const data = await response.json();

    // Extract recipes from saved-recipes relations
    const recipes = data.data
      .map((savedRecipe) => savedRecipe.recipe)
      .filter(Boolean); // Remove any null recipes

    // Fill in missing photos (older AI recipes) and remember them.
    await Promise.all(
      recipes
        .filter((r) => !r.imageUrl)
        .slice(0, 8)
        .map(async (r) => {
          r.imageUrl = await findDishPhoto(r.title);
          if (r.imageUrl) storeRecipeImage(r.documentId, r.imageUrl);
        }),
    );

    return {
      success: true,
      recipes,
      count: recipes.length,
    };
  } catch (error) {
    console.error("Error fetching saved recipes:", error);
    throw new Error(error.message || "Failed to load saved recipes");
  }
}

// Save a recipe by title, generating it first if Servd doesn't have it yet
// (used when saving a TheMealDB dish from the dashboard or Explore).
export async function saveRecipeByTitle(title, imageUrl) {
  const result = await getOrGenerateRecipe({ recipeName: title, imageUrl });
  if (!result?.success || !result.recipeId) {
    throw new Error(result?.error || "Couldn't save this recipe right now.");
  }
  const save = new FormData();
  save.append("recipeId", result.recipeId);
  await saveRecipeToCollection(save);
  return { success: true, title: result.recipe.title };
}

// Remove a saved recipe by its title.
export async function unsaveRecipeByTitle(title) {
  const user = await checkUser();
  if (!user) throw new Error("User not authenticated");
  const res = await fetch(
    `${STRAPI_URL}/api/saved-recipes?filters[user][id][$eq]=${user.id}&filters[recipe][title][$eqi]=${encodeURIComponent(title)}`,
    { headers: { Authorization: `Bearer ${STRAPI_API_TOKEN}` }, cache: "no-store" },
  );
  if (!res.ok) throw new Error("Failed to find saved recipe");
  const data = await res.json();
  for (const row of data.data || []) {
    await fetch(`${STRAPI_URL}/api/saved-recipes/${row.documentId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${STRAPI_API_TOKEN}` },
    });
  }
  return { success: true };
}
