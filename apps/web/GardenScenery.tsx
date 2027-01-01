import { memo } from 'react'
import { flowers, selectedViews, skies, views, type GardenLayers } from './gardenScenes'

export const Scenery = memo(function Scenery({ layers }: { layers: GardenLayers }) {
  const { sky, view, left, right } = layers
  const landscape = selectedViews(view)
  const bokeh = flowers[left] || flowers[right]
  return <>
    {skies[sky] && <img alt="" className="garden-clouds" src={skies[sky]} />}
    {sky === 'stars' && <div className="garden-stars" />}
    {landscape.length > 0 && <div className="garden-distance" data-layered={landscape.length > 1 || undefined}>
      {landscape.map(id => <img key={id} alt="" className="garden-horizon" data-view={id} src={views[id]} decoding="async" />)}
    </div>}
    {flowers[left] && <img alt="" className="garden-cosmos" data-flower={left} src={flowers[left]} />}
    {flowers[right] && <img alt="" className="garden-flax" data-flower={right} src={flowers[right]} />}
    {bokeh && <img alt="" className="garden-bokeh" src={bokeh} />}
    {layers.weather !== 'fair' && <div className="garden-atmosphere" data-weather={layers.weather} />}
  </>
})
