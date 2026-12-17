# IPTV Assets

## Channel Placeholder Image

The IPTV viewer component references `assets/images/tv-placeholder.png` for channels without logos.

### Option 1: Use Data URL (No file needed)

Update the component to use an inline SVG placeholder:

```typescript
getChannelLogo(channel: IptvChannel): string {
  return channel.logoUrl || 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect fill="%23f0f0f0" width="100" height="100"/><text x="50" y="50" text-anchor="middle" dominant-baseline="middle" font-size="40" fill="%23999">📺</text></svg>';
}
```

### Option 2: Add a PNG/SVG file

Create `frontend/src/assets/images/tv-placeholder.png` with a simple TV icon or placeholder graphic.

### Option 3: Use External Service

Use a service like placeholder.com:
```typescript
getChannelLogo(channel: IptvChannel): string {
  return channel.logoUrl || 'https://via.placeholder.com/150x150/f0f0f0/999999?text=TV';
}
```

## Current Implementation

The component has `(error)` handlers that will display a fallback if the logo fails to load, so channels without logos will gracefully show the placeholder.
